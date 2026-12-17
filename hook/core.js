// @ts-check
'use strict';
/**
 * Claude Notifier — hook-side core.
 *
 * This file is the ONE place that decides whether a Claude Code chat has
 * really finished. The VS Code extension only renders what this decides.
 *
 * Why a decision is needed at all: Claude Code fires the `Stop` hook at the end
 * of EVERY main-agent turn. When the chat runs background agents or shells, the
 * main agent ends a turn while that work is still running ("waiting for the
 * agents"), and ends another turn each time one of them reports back. Every one
 * of those used to ring "Claude has finished the task."
 *
 * The rule (measured on 834 real turn ends, see README):
 *   - any background agent / workflow / other agent-like task still in flight
 *       -> still working (it will wake the chat when it finishes)
 *   - a background shell or monitor started since the user's last message
 *       -> still working (the chat launched it for the current request)
 *   - otherwise -> finished. Shells left over from an EARLIER request (a dev
 *       server, a long job) do not hold the notification back.
 *
 * Copied by the extension to ~/.claude/hooks/claude-notifier/ and run by
 * Claude Code as `node .../on-stop.js` (and on-permission.js, on-question.js).
 * Everything is resolved relative to this file's folder, so tests can run a
 * copy in a temp folder.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const EVENT_VERSION = 1;
/** Statuses that mean a background task is no longer running. */
const TERMINAL_STATUSES = new Set([
  'completed', 'complete', 'done', 'finished', 'succeeded', 'success',
  'failed', 'failure', 'error', 'errored', 'killed', 'stopped', 'cancelled',
  'canceled', 'aborted', 'exited', 'timeout', 'timed_out', 'terminated',
]);
/** Task types that are processes rather than agents. Everything else is agent-like. */
const SHELL_LIKE_TYPES = new Set(['shell', 'monitor', 'bash', 'local_bash', 'powershell']);
const HOOK_WATCHDOG_MS = 4000;
const MARKER_FRESH_MS = 3 * 60 * 1000;
const LOG_MAX_BYTES = 512 * 1024;
const TITLE_MAX_CHARS = 80;
const SCAN_CHUNK_BYTES = 1 << 20;
/** Never read more than this much of a transcript looking for the last human prompt. */
const SCAN_MAX_BYTES = 32 << 20;
/** Claude Code waits for the hook: give the transcript scan at most this long. */
const SCAN_TIME_BUDGET_MS = 1500;
/** Keep looking for a chat title for at most this much transcript. */
const TITLE_SCAN_MAX_BYTES = 8 << 20;

/** @param {string} [dir] */
function pathsFor(dir = __dirname) {
  const hooksRoot = path.dirname(dir);
  return {
    dir,
    events: path.join(dir, 'events'),
    active: path.join(dir, 'active.d'),
    config: path.join(dir, 'config.json'),
    muted: path.join(dir, 'muted'),
    log: path.join(dir, 'notifier.log'),
    // Left by Claude Notifier <= 2.2 / 99.0.0. Only used while an old
    // extension instance is still running (until its window reloads).
    legacyActive: path.join(hooksRoot, 'claude-notifier-active.d'),
    legacySignal: path.join(hooksRoot, 'claude-signal'),
    legacyMuted: path.join(hooksRoot, 'claude-notifier-muted'),
  };
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/**
 * @typedef {{id?: string, type?: string, status?: string, description?: string, command?: string, agent_type?: string, name?: string}} BackgroundTask
 * @typedef {{verdict: 'skip'|'finished'|'working', reason: string, agents: BackgroundTask[], oldAgents: BackgroundTask[], freshShells: BackgroundTask[], oldShells: BackgroundTask[]}} StopDecision
 */

/** @param {BackgroundTask} task */
function isInFlight(task) {
  const status = String(task?.status ?? '').trim().toLowerCase();
  return !TERMINAL_STATUSES.has(status);
}

/** @param {BackgroundTask} task */
function isShellLike(task) {
  return SHELL_LIKE_TYPES.has(String(task?.type ?? '').trim().toLowerCase());
}

/**
 * Decide whether a Stop event means the chat is really finished.
 * @param {any} payload Stop hook input from Claude Code.
 * @param {{freshIds: Set<string>, foundHumanPrompt: boolean, turnStart?: 'human'|'wake'|null} | null} scan
 *   Background task ids launched since the user's last message, and what
 *   started this turn (from the transcript). null when it could not be read.
 * @returns {StopDecision}
 */
function decideStop(payload, scan) {
  const empty = { agents: [], oldAgents: [], freshShells: [], oldShells: [] };
  if (payload?.stop_hook_active === true) {
    return { verdict: 'skip', reason: 'stop hook is already continuing the turn', ...empty };
  }
  const tasks = payload?.background_tasks;
  if (!Array.isArray(tasks)) {
    // Older Claude Code builds do not report background work. Behave like the
    // original notifier rather than going silent.
    return { verdict: 'finished', reason: 'no background_tasks in payload (older Claude Code?)', ...empty };
  }
  const inFlight = tasks.filter((t) => t && typeof t === 'object' && isInFlight(t));
  // "For the current request" = launched after the user's last message, which
  // only a readable transcript with that message found can prove.
  const trusted = scan !== null && scan.foundHumanPrompt;
  const isFresh = (/** @type {BackgroundTask} */ t) => trusted && typeof t.id === 'string' && scan.freshIds.has(t.id);
  // A turn the chat started itself (an agent reported back, another session,
  // a schedule) is not an answer the user is waiting for: while any agent
  // runs, the chat will wake again, so it is still working.
  const wokeItself = scan?.turnStart === 'wake';
  // In a turn the user started, agents hold the notification back unless the
  // transcript proves they come from an EARLIER request (then a hung one
  // cannot mute the user's new questions for good).
  const holdsBack = (/** @type {BackgroundTask} */ t) => wokeItself || !trusted || isFresh(t);
  const agentLike = inFlight.filter((t) => !isShellLike(t));
  const agents = agentLike.filter(holdsBack);
  const oldAgents = agentLike.filter((t) => !holdsBack(t));
  // Shells hold it back only when proven to be for the current request, so an
  // unexpected transcript can never mute a chat behind a dev server.
  const shells = inFlight.filter(isShellLike);
  const freshShells = shells.filter(isFresh);
  const oldShells = shells.filter((t) => !isFresh(t));
  const all = { agents, oldAgents, freshShells, oldShells };

  if (agents.length > 0) {
    return { verdict: 'working', reason: `${plural(agents.length, 'background agent')} still running`, ...all };
  }
  if (freshShells.length > 0) {
    return { verdict: 'working', reason: `${plural(freshShells.length, 'background shell')} started for this request still running`, ...all };
  }
  const leftovers = [
    oldAgents.length ? plural(oldAgents.length, 'agent') : '',
    oldShells.length ? plural(oldShells.length, 'shell') : '',
  ].filter(Boolean).join(' and ');
  const reason = leftovers ? `finished (${leftovers} from an earlier request still running)` : 'finished';
  return { verdict: 'finished', reason, ...all };
}

/** @param {number} n @param {string} word */
function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// ---------------------------------------------------------------------------
// Transcript scan: what was launched since the user's last message, and the
// chat's title. Reads the JSONL transcript backwards in chunks so a 100 MB
// transcript costs about as much as a small one.
// ---------------------------------------------------------------------------

/**
 * Prompt origins that are NOT the human, as seen in real transcripts
 * (README "Evidence"). Origins not listed here count as human, so an origin
 * Claude Code adds later makes the notifier ring rather than go quiet.
 */
const NON_HUMAN_ORIGIN_KINDS = new Set(['task-notification', 'peer', 'scheduled', 'cron', 'system', 'hook', 'wakeup', 'loop']);
const NON_HUMAN_TURN_ORIGINS = new Set(['task_notification', 'task-notification', 'peer', 'scheduled', 'cron', 'system', 'hook', 'wakeup', 'loop']);

/** Lines that are never a request, even with nothing marking them non-human. */
const NOT_A_PROMPT = /^(<local-command-(stdout|stderr)>|\[Request interrupted by user)/;

/**
 * The text of a user entry that is not a tool result; null otherwise.
 * @param {any} o
 * @returns {string|null}
 */
function entryText(o) {
  const content = o?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some((b) => b && b.type === 'tool_result')) return null;
  return content.filter((b) => b && b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
}

/**
 * Does this entry say it did not come from the human (a background task
 * reporting back, another session, a schedule, the harness)?
 * @param {any} o @param {string} text
 */
function hasNonHumanMark(o, text) {
  if (text.trimStart().startsWith('<task-notification>')) return true;
  const originKind = o.origin?.kind;
  if (typeof originKind === 'string' && NON_HUMAN_ORIGIN_KINDS.has(originKind)) return true;
  if (typeof o.turnOrigin === 'string' && NON_HUMAN_TURN_ORIGINS.has(o.turnOrigin)) return true;
  return o.promptSource === 'system';
}

/**
 * Is this transcript entry a message the human typed (as opposed to a tool
 * result, a background-task wake-up, a scheduled prompt or a meta entry)?
 * @param {any} o
 */
function isHumanPrompt(o) {
  if (!o || o.type !== 'user' || o.isSidechain || o.isMeta || o.isCompactSummary || o.toolUseResult) return false;
  const text = entryText(o);
  if (text === null || hasNonHumanMark(o, text)) return false;
  return !NOT_A_PROMPT.test(text.trimStart());
}

/**
 * What a turn-starting entry says about who started the turn: the user
 * ('human'), or the chat itself ('wake': a background task reporting back,
 * another session, a schedule; these may be meta entries). null for entries
 * that say neither (tool results, local-command lines, plain meta lines).
 * @param {any} o
 * @returns {'human'|'wake'|null}
 */
function promptKind(o) {
  if (!o || o.type !== 'user' || o.isSidechain || o.isCompactSummary || o.toolUseResult) return null;
  const text = entryText(o);
  if (text === null) return null;
  if (hasNonHumanMark(o, text)) return 'wake';
  return isHumanPrompt(o) ? 'human' : null;
}

/**
 * Task ids a main-thread tool result mentions: Bash run_in_background
 * (backgroundTaskId), async Agent (agentId), Monitor ({taskId, timeoutMs,
 * persistent} — no status field), workflows (taskId). Only ids that also show
 * up in background_tasks are ever consulted, so collecting generously is safe.
 * @param {any} o
 * @returns {string[]}
 */
function launchedTaskIds(o) {
  if (!o || o.isSidechain) return [];
  const r = o.toolUseResult;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
  return [r.backgroundTaskId, r.taskId, r.agentId, r.shellId].filter((x) => typeof x === 'string' && x.length > 0);
}

/**
 * @typedef {{freshIds: Set<string>, foundHumanPrompt: boolean, turnStart: 'human'|'wake'|null, customTitle: string|null, aiTitle: string|null, lastPrompt: string|null, bytesScanned: number, linesAfterAiTitle: number, outOfTime: boolean, group: {id: string, kind: 'human'|'wake'|null}|null}} TranscriptScan
 *
 * Turns: every entry of a turn carries the turn's promptId, and the turn's
 * FIRST entry says who started it. Read backwards, a turn is complete when an
 * entry of an earlier turn shows up; only then is it classified (`group`).
 * Later entries of a turn can look human without being a request (/model and
 * its output, "[Request interrupted by user]", text injected by tools), so
 * they never decide. Entries without a promptId (older Claude Code) fall back
 * to judging each prompt line on its own.
 */

/**
 * Claude Code re-records the chat's titles every turn, the custom title (if the
 * user renamed the chat) on the line just before the generated one. So once
 * the newest generated title is found, a custom title is either within a few
 * lines or does not exist.
 */
const CUSTOM_TITLE_LOOKBEHIND_LINES = 40;

/**
 * @param {string} file
 * @param {{promptId?: string, chunkBytes?: number, maxBytes?: number, titleMaxBytes?: number, timeBudgetMs?: number}} [opts]
 *   promptId: the Stop payload's prompt_id; finds what started this turn.
 * @returns {TranscriptScan}
 */
function scanTranscript(file, opts = {}) {
  const chunkBytes = opts.chunkBytes ?? SCAN_CHUNK_BYTES;
  const maxBytes = opts.maxBytes ?? SCAN_MAX_BYTES;
  const titleMaxBytes = opts.titleMaxBytes ?? TITLE_SCAN_MAX_BYTES;
  const deadline = Date.now() + (opts.timeBudgetMs ?? SCAN_TIME_BUDGET_MS);
  /** @type {TranscriptScan} */
  const result = { freshIds: new Set(), foundHumanPrompt: false, turnStart: null, customTitle: null, aiTitle: null, lastPrompt: null, bytesScanned: 0, linesAfterAiTitle: 0, outOfTime: false, group: null };
  const fd = fs.openSync(file, 'r');
  try {
    let pos = fs.fstatSync(fd).size;
    /** @type {Buffer} bytes of an incomplete line carried to the next (earlier) chunk */
    let carry = Buffer.alloc(0);
    const wantMore = () => {
      const needPrompt = !result.foundHumanPrompt && result.bytesScanned < maxBytes;
      const needTitle = result.customTitle === null && result.bytesScanned < titleMaxBytes &&
        (result.aiTitle === null || result.linesAfterAiTitle < CUSTOM_TITLE_LOOKBEHIND_LINES);
      return needPrompt || needTitle;
    };
    while (pos > 0 && wantMore()) {
      if (Date.now() > deadline) {
        // Out of time: what was found stands; an unfound prompt leaves the
        // scan untrusted, which leans towards notifying.
        result.outOfTime = true;
        break;
      }
      const size = Math.min(chunkBytes, pos);
      pos -= size;
      const chunk = Buffer.alloc(size);
      fs.readSync(fd, chunk, 0, size, pos);
      result.bytesScanned += size;
      let buf = Buffer.concat([chunk, carry]);
      // The first line of buf may be cut off unless we are at the file start.
      let start = 0;
      if (pos > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) { carry = buf; continue; }
        carry = buf.subarray(0, nl);
        start = nl + 1;
      } else {
        carry = Buffer.alloc(0);
      }
      const lines = buf.subarray(start).toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        visitLine(lines[i], result, opts.promptId);
        if (!wantMore()) break;
      }
    }
    // At the start of the file the earliest turn is complete too.
    if (pos === 0 && result.group && !result.foundHumanPrompt) closeTurn(result, opts.promptId);
  } finally {
    fs.closeSync(fd);
  }
  return result;
}

/**
 * The turn being read is complete: classify it by its first entry.
 * @param {TranscriptScan} result @param {string} [promptId]
 */
function closeTurn(result, promptId) {
  const g = result.group;
  result.group = null;
  if (!g) return;
  if (promptId && g.id === promptId) result.turnStart = g.kind;
  if (g.kind === 'human') result.foundHumanPrompt = true;
}

/** @param {string} line @param {TranscriptScan} result @param {string} [promptId] */
function visitLine(line, result, promptId) {
  if (line.length < 2) return;
  if (result.aiTitle !== null) result.linesAfterAiTitle++;
  const maybeTitle = line.includes('"custom-title"') || line.includes('"ai-title"') || line.includes('"last-prompt"');
  const maybeLaunch = !result.foundHumanPrompt && line.includes('"toolUseResult"') &&
    (line.includes('"taskId"') || line.includes('"agentId"') || line.includes('"backgroundTaskId"') || line.includes('"shellId"'));
  const maybePrompt = !result.foundHumanPrompt && !line.includes('"toolUseResult"') && line.includes('"type":"user"');
  if (!maybeTitle && !maybeLaunch && !maybePrompt) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (maybeTitle) {
    if (o.type === 'custom-title' && result.customTitle === null && typeof o.customTitle === 'string' && o.customTitle.trim()) result.customTitle = o.customTitle.trim();
    else if (o.type === 'ai-title' && result.aiTitle === null && typeof o.aiTitle === 'string' && o.aiTitle.trim()) result.aiTitle = o.aiTitle.trim();
    else if (o.type === 'last-prompt' && result.lastPrompt === null && typeof o.lastPrompt === 'string' && o.lastPrompt.trim()) result.lastPrompt = o.lastPrompt.trim();
  }
  if (!maybeLaunch && !maybePrompt) return;
  if (o.type !== 'user' || o.isSidechain) return;
  const id = typeof o.promptId === 'string' && o.promptId ? o.promptId : null;
  if (result.group && id !== result.group.id) {
    // This entry is from an earlier turn: the one read so far is complete.
    closeTurn(result, promptId);
    if (result.foundHumanPrompt) return; // the user's last message was its start
  }
  if (id && !result.group) result.group = { id, kind: null };
  if (maybeLaunch) for (const taskId of launchedTaskIds(o)) result.freshIds.add(taskId);
  if (!maybePrompt) return;
  const kind = promptKind(o);
  if (id) {
    // Read backwards, the last entry seen that says who started the turn is
    // the turn's earliest one.
    if (kind && result.group) result.group.kind = kind;
  } else if (kind === 'human') {
    result.foundHumanPrompt = true;
  }
}

/**
 * The name the user sees for this chat: their own name for it, else the
 * generated title VS Code shows, else the start of their last prompt, else the
 * project folder.
 * @param {Pick<TranscriptScan,'customTitle'|'aiTitle'|'lastPrompt'> | null} scan
 * @param {string} [cwd]
 */
function chatTitle(scan, cwd) {
  const raw = scan?.customTitle || scan?.aiTitle || scan?.lastPrompt || (cwd ? path.basename(cwd) : '') || 'Claude Code';
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > TITLE_MAX_CHARS ? `${oneLine.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : oneLine;
}

// ---------------------------------------------------------------------------
// Who shows the notification: the new extension, an old extension instance
// still running from before the upgrade, or this hook itself (terminal use).
// ---------------------------------------------------------------------------

/** @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {any} */ (e).code === 'EPERM'; }
}

/**
 * Live extension instances. A marker counts only if its process is alive AND
 * the extension refreshed it recently, so a crashed window whose PID was later
 * reused cannot silence notifications for long.
 * @param {ReturnType<typeof pathsFor>} p
 * @param {number} [now]
 */
function liveExtensionMarkers(p, now = Date.now()) {
  /** @type {{pid: number, folders: string[]}[]} */
  const live = [];
  let names = [];
  try { names = fs.readdirSync(p.active); } catch { return live; }
  for (const name of names) {
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || String(pid) !== name) continue;
    const file = path.join(p.active, name);
    try {
      if (now - fs.statSync(file).mtimeMs > MARKER_FRESH_MS) continue;
      if (!isPidAlive(pid)) continue;
      let folders = [];
      try { folders = JSON.parse(fs.readFileSync(file, 'utf8')).folders ?? []; } catch { /* marker being rewritten */ }
      live.push({ pid, folders: Array.isArray(folders) ? folders : [] });
    } catch { /* marker vanished */ }
  }
  return live;
}

const LEGACY_CHECK_TTL_MS = 10 * 60 * 1000;
/** A "could not tell" is asked again sooner than a real answer. */
const LEGACY_NO_ANSWER_TTL_MS = 60 * 1000;
/** Scan budget (1.5 s) + this must stay under the 4 s watchdog. */
const TASKLIST_TIMEOUT_MS = 2000;

/**
 * Does this `tasklist /FO CSV /NH` output name a VS Code process?
 * @param {string} csv e.g. `"Code.exe","36720","Console","1","339,012 K"`
 * @param {string} [expected] image name to accept instead (tests only)
 */
function isVsCodeImage(csv, expected) {
  const image = (String(csv).match(/^"([^"]+)"/m) ?? [])[1];
  if (typeof image !== 'string') return false;
  return expected ? image.toLowerCase() === expected.toLowerCase() : /^code(-insiders)?\.exe$/i.test(image);
}

/**
 * Is this PID really a VS Code process? Old markers have no heartbeat, so a
 * crashed window's marker plus a reused PID would otherwise look alive for
 * ever. `tasklist` costs 0.5-3 s, so answers are cached for 10 minutes.
 *
 * When `tasklist` cannot answer (timed out under load, missing), the answer
 * is "no", remembered for only a minute: the hook then rings a real finish
 * itself rather than handing it to a window that may be gone.
 * @param {ReturnType<typeof pathsFor>} p
 * @param {number} pid
 */
function isVsCodeProcess(p, pid) {
  if (process.platform !== 'win32') return true;
  const cacheFile = path.join(p.dir, 'legacy-check.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* none yet */ }
  const hit = cache[pid];
  if (hit && Date.now() - hit.at < (hit.noAnswer ? LEGACY_NO_ANSWER_TTL_MS : LEGACY_CHECK_TTL_MS)) return hit.isCode;
  let entry;
  try {
    const out = require('child_process').execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: TASKLIST_TIMEOUT_MS, windowsHide: true });
    // Tests name their own stand-in process; nothing else sets this.
    entry = { isCode: isVsCodeImage(out, process.env.CLAUDE_NOTIFIER_VSCODE_IMAGE), at: Date.now() };
  } catch {
    entry = { isCode: false, noAnswer: true, at: Date.now() };
  }
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, [pid]: entry }));
  } catch { /* cache is optional */ }
  return entry.isCode;
}

/** @param {ReturnType<typeof pathsFor>} p */
function legacyExtensionAlive(p) {
  let names = [];
  try { names = fs.readdirSync(p.legacyActive); } catch { return false; }
  return names.some((name) => {
    const pid = Number.parseInt(name, 10);
    return isPidAlive(pid) && isVsCodeProcess(p, pid);
  });
}

/** @param {ReturnType<typeof pathsFor>} p */
function isMuted(p) {
  return fs.existsSync(p.muted) || fs.existsSync(p.legacyMuted);
}

/**
 * Atomically drop one event file for the extension to pick up.
 * @param {ReturnType<typeof pathsFor>} p
 * @param {object} event
 */
function writeEvent(p, event) {
  fs.mkdirSync(p.events, { recursive: true });
  const base = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmp = path.join(p.events, `${base}.tmp`);
  const file = path.join(p.events, `${base}.json`);
  fs.writeFileSync(tmp, JSON.stringify(event));
  fs.renameSync(tmp, file);
  return file;
}

/** @param {ReturnType<typeof pathsFor>} p @param {object} entry */
function appendLog(p, entry) {
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    try {
      if (fs.statSync(p.log).size > LOG_MAX_BYTES) fs.renameSync(p.log, `${p.log}.1`);
    } catch { /* no log yet */ }
    fs.appendFileSync(p.log, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch { /* logging must never break the hook */ }
}

// ---------------------------------------------------------------------------
// Terminal fallback: no extension is running, so the hook plays the sound
// itself. Detached, so Claude Code never waits for the sound to finish.
// ---------------------------------------------------------------------------

const WIN_SOUNDS = {
  'Windows Notify': 'C:\\Windows\\Media\\Windows Notify.wav', tada: 'C:\\Windows\\Media\\tada.wav',
  chimes: 'C:\\Windows\\Media\\chimes.wav', chord: 'C:\\Windows\\Media\\chord.wav',
  ding: 'C:\\Windows\\Media\\ding.wav', notify: 'C:\\Windows\\Media\\notify.wav',
  ringin: 'C:\\Windows\\Media\\ringin.wav', 'Windows Background': 'C:\\Windows\\Media\\Windows Background.wav',
};
const MAC_SOUND_NAMES = ['Basso', 'Blow', 'Bottle', 'Frog', 'Funk', 'Glass', 'Hero', 'Morse', 'Ping', 'Pop', 'Purr', 'Sosumi', 'Submarine', 'Tink'];
/** Config key and default sound per event kind (same defaults as the original extension). */
const KIND_CONFIG = {
  finished: { key: 'taskCompleted', win: 'C:\\Windows\\Media\\tada.wav', mac: 'Hero' },
  permission: { key: 'needsPermission', win: 'C:\\Windows\\Media\\Windows Notify.wav', mac: 'Glass' },
  question: { key: 'asksQuestion', win: 'C:\\Windows\\Media\\Windows Notify.wav', mac: 'Funk' },
};

/** @param {ReturnType<typeof pathsFor>} p @param {'finished'|'permission'|'question'} kind */
function eventConfig(p, kind) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(p.config, 'utf8'))?.[KIND_CONFIG[kind].key] ?? {}; } catch { /* defaults */ }
  return { level: typeof cfg.level === 'string' ? cfg.level : 'sound+popup', sound: typeof cfg.sound === 'string' ? cfg.sound : '' };
}

/** @param {string} name @param {'finished'|'permission'|'question'} kind */
function resolveSound(name, kind) {
  if (process.platform === 'win32') {
    if (WIN_SOUNDS[name]) return WIN_SOUNDS[name];
    if (name && fs.existsSync(name)) return name;
    return KIND_CONFIG[kind].win;
  }
  if (MAC_SOUND_NAMES.includes(name)) return `/System/Library/Sounds/${name}.aiff`;
  if (name && fs.existsSync(name)) return name;
  return `/System/Library/Sounds/${KIND_CONFIG[kind].mac}.aiff`;
}

/**
 * @param {ReturnType<typeof pathsFor>} p
 * @param {'finished'|'permission'|'question'} kind
 * @param {string} heading
 * @param {string} body
 */
function terminalFallback(p, kind, heading, body) {
  const { level, sound } = eventConfig(p, kind);
  const wantSound = level === 'sound+popup' || level === 'sound';
  const wantPopup = level === 'sound+popup' || level === 'popup';
  const soundPath = resolveSound(sound, kind);
  if (process.env.CLAUDE_NOTIFIER_DRY_RUN === '1') return { dryRun: true, wantSound, wantPopup, soundPath };
  if (process.platform === 'win32') {
    const q = (/** @type {string} */ s) => s.replace(/'/g, "''");
    const parts = [];
    if (wantSound) parts.push(`$s='${q(soundPath)}'; if(Test-Path $s){(New-Object Media.SoundPlayer $s).PlaySync()}else{[console]::Beep(800,300)}`);
    if (wantPopup) parts.push(`Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(4000,'${q(heading)}','${q(body)}',[System.Windows.Forms.ToolTipIcon]::None); Start-Sleep -Milliseconds 4500; $n.Dispose()`);
    if (parts.length === 0) return { wantSound, wantPopup, soundPath };
    const encoded = Buffer.from(parts.join('; '), 'utf16le').toString('base64');
    spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    if (wantSound) spawn('afplay', [soundPath], { detached: true, stdio: 'ignore' }).unref();
    if (wantPopup) {
      const esc = (/** @type {string} */ s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      spawn('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(heading)}"`], { detached: true, stdio: 'ignore' }).unref();
    }
  }
  return { wantSound, wantPopup, soundPath };
}

// ---------------------------------------------------------------------------
// Hook entry point shared by on-stop.js, on-permission.js, on-question.js
// ---------------------------------------------------------------------------

/** @returns {Promise<string>} */
function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { raw += c; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

/** @param {BackgroundTask[]} tasks */
function brief(tasks) {
  return tasks.slice(0, 8).map((t) => ({ type: t.type ?? '', description: String(t.description ?? t.name ?? t.command ?? '').slice(0, 120) }));
}

/**
 * Turn one hook invocation into an event (or nothing).
 * @param {'stop'|'permission'|'question'} hook
 * @param {any} payload
 */
function buildEvent(hook, payload) {
  const transcriptPath = typeof payload?.transcript_path === 'string' ? payload.transcript_path : '';
  /** @type {TranscriptScan|null} */
  let scan = null;
  let scanError = null;
  if (transcriptPath) {
    const promptId = typeof payload?.prompt_id === 'string' && payload.prompt_id ? payload.prompt_id : undefined;
    try { scan = scanTranscript(transcriptPath, { promptId }); } catch (e) { scanError = String(/** @type {any} */ (e)?.message ?? e); }
  }
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
  const common = {
    v: EVENT_VERSION,
    ts: Date.now(),
    sessionId: typeof payload?.session_id === 'string' ? payload.session_id : '',
    cwd,
    transcriptPath,
    title: chatTitle(scan, cwd),
  };
  if (hook === 'stop') {
    const decision = decideStop(payload, scan);
    return {
      scan,
      scanError,
      decision,
      event: {
        ...common,
        kind: decision.verdict === 'finished' ? 'finished' : decision.verdict === 'working' ? 'working' : 'skip',
        reason: decision.reason,
        agents: brief(decision.agents),
        oldAgents: brief(decision.oldAgents),
        freshShells: brief(decision.freshShells),
        oldShells: brief(decision.oldShells),
      },
    };
  }
  if (hook === 'question') {
    if (payload?.tool_name !== 'AskUserQuestion') return { scanError, decision: null, event: { ...common, kind: 'skip', reason: `not AskUserQuestion (${payload?.tool_name})` } };
    return { scanError, decision: null, event: { ...common, kind: 'question', reason: 'asked a question' } };
  }
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  return { scanError, decision: null, event: { ...common, kind: 'permission', reason: 'needs permission', tool } };
}

/** @param {{kind: string, title: string, tool?: string, oldShells?: unknown[]}} event */
function headlineFor(event) {
  if (event.kind === 'finished') return { heading: 'Claude finished', body: event.title };
  if (event.kind === 'question') return { heading: 'Claude has a question', body: event.title };
  return { heading: 'Claude needs permission', body: event.tool ? `${event.title} (${event.tool})` : event.title };
}

/**
 * Route an event to whoever should show it. Returns what was done, for the log.
 * @param {ReturnType<typeof pathsFor>} p
 * @param {any} event
 */
function dispatch(p, event) {
  if (event.kind === 'skip') return 'skipped';
  const notifies = event.kind === 'finished' || event.kind === 'question' || event.kind === 'permission';
  let handOffError = null;
  try {
    if (liveExtensionMarkers(p).length > 0) {
      writeEvent(p, event);
      return 'sent to extension';
    }
    if (legacyExtensionAlive(p)) {
      // An extension window from before the upgrade is still running. It only
      // understands the old one-line signal file and rings on every "done", so
      // it is told only about real finishes.
      if (!notifies) return 'held back (old extension window)';
      const word = event.kind === 'finished' ? 'done' : event.kind === 'question' ? 'question' : 'input';
      fs.writeFileSync(p.legacySignal, `${word} ${Math.floor(Date.now() / 1000)}`);
      return `sent to old extension window (${word})`;
    }
  } catch (e) {
    // Could not hand the event over: play it here rather than lose it.
    handOffError = String(/** @type {any} */ (e)?.message ?? e);
  }
  const prefix = handOffError ? `hand-off failed (${handOffError}); ` : '';
  if (!notifies) return `${prefix}held back`;
  if (isMuted(p)) return `${prefix}muted`;
  const { heading, body } = headlineFor(event);
  const r = terminalFallback(p, event.kind, heading, body);
  return prefix + (r.dryRun ? `terminal fallback (dry run: sound=${r.wantSound} popup=${r.wantPopup})` : 'terminal fallback');
}

/**
 * @param {'stop'|'permission'|'question'} hook
 * @param {{dir?: string, readInput?: () => Promise<string>}} [opts]
 */
async function runHook(hook, opts = {}) {
  const started = Date.now();
  const p = pathsFor(opts.dir);
  const watchdog = setTimeout(() => {
    appendLog(p, { hook, error: `watchdog: gave up after ${HOOK_WATCHDOG_MS} ms` });
    process.exit(0);
  }, HOOK_WATCHDOG_MS);
  watchdog.unref();
  try {
    const raw = await (opts.readInput ?? readStdin)();
    let payload;
    try { payload = JSON.parse(raw); } catch {
      appendLog(p, { hook, error: 'stdin was not JSON', sample: raw.slice(0, 200) });
      return;
    }
    const { event, decision, scanError, scan } = buildEvent(hook, payload);
    const action = dispatch(p, event);
    appendLog(p, {
      hook,
      session: event.sessionId.slice(0, 8),
      title: event.title,
      kind: event.kind,
      reason: event.reason,
      action,
      ...(decision ? {
        agents: decision.agents.length,
        oldAgents: decision.oldAgents.length,
        freshShells: decision.freshShells.length,
        oldShells: decision.oldShells.length,
        tasks: (Array.isArray(payload.background_tasks) ? payload.background_tasks : []).map((t) => `${t?.type}:${t?.status}`),
        promptFound: scan ? scan.foundHumanPrompt : null,
        turn: scan ? scan.turnStart : null,
        scannedKB: scan ? Math.round(scan.bytesScanned / 1024) : null,
        ...(scan?.outOfTime ? { scanOutOfTime: true } : {}),
      } : {}),
      ...(scanError ? { scanError } : {}),
      ms: Date.now() - started,
    });
  } catch (e) {
    appendLog(p, { hook, error: String(/** @type {any} */ (e)?.stack ?? e) });
  } finally {
    clearTimeout(watchdog);
  }
}

module.exports = {
  EVENT_VERSION,
  MARKER_FRESH_MS,
  pathsFor,
  appendLog,
  decideStop,
  isHumanPrompt,
  promptKind,
  launchedTaskIds,
  scanTranscript,
  chatTitle,
  liveExtensionMarkers,
  legacyExtensionAlive,
  isVsCodeImage,
  writeEvent,
  buildEvent,
  dispatch,
  headlineFor,
  runHook,
  resolveSound,
};
