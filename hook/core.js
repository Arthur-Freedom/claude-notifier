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
/**
 * Task types that are processes rather than agents. Everything else is
 * agent-like. Labels as the docs give them, plus Claude Code 2.1.351's raw
 * kinds (its task enum), which a hook may receive for unmapped types.
 */
const SHELL_LIKE_TYPES = new Set(['shell', 'monitor', 'bash', 'local_bash', 'powershell', 'monitor_mcp', 'monitor_ws']);
/**
 * Claude Code's own housekeeping (memory consolidation, post-turn memory,
 * the auto-mode classifier): not work the user asked for, so never a reason
 * to stay quiet, and never worth naming.
 */
const IGNORED_TYPES = new Set(['dream', 'post_turn_memory', 'auto_mode_scan']);

/*
 * Shells that never end on their own. Measured on 3,699 real Stops (audit
 * 2026-12-18): a dev server or watcher started for the request held the ring
 * back for good 23 times (the chat had finished; gaps up to 9.5 hours). These
 * patterns, checked by hand on all 29 real matches, fix 20 of the 23 and add
 * 4 rings (one clearly early: a server that crashed 2.6 min after starting).
 * Monitors are left alone: letting them go fixed 3 misses but added 13 false
 * rings. Finite look-alikes ("wait for the server", "until", "then") still hold.
 */
const SERVER_CMD = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b|\bnext\s+(dev|start)\b|\bvite(\s+--|\s*$|\s+dev\b|\s+preview\b)|\bwrangler\s+(pages\s+)?dev\b|\bhttp\.server\b|\bhttp-server\b|\blive-server\b|\bnodemon\b|\buvicorn\b|\bgunicorn\b|\bflask\s+run\b|\.m?js\s+serve\b|\bserve\s+(-l|-p|--port)\b|webpack-dev-server|\bollama\s+serve\b|\bnode\s+\S*gateway\S*/i;
const SERVER_DESC = /^(start|restart|re-start|boot|launch|serve|keep)\b(?![^,;]*\b(then|until|and (check|verify|confirm|test|wait|run))\b)[^,;]*\b(server|gateway)\b|^serve\b/i;
const LOOP_CMD = /\bwhile\s+(true|:)\s*;|\bwhile\s*\(\s*\$?true\s*\)|\bfor\s*\(\s*;\s*;\s*\)|\btail\s+(-n\s*\+?\d+\s+)?-[fF]\b|\bGet-Content\b[^|;]*-Wait\b/i;
const LOOP_DESC = /^(?!.*\b(until|then)\b).*(\bevery\s+\d+\s*(s|sec|secs|seconds|m|min|minutes)\b|\bwatchdog\b|^(start|restart)\b.*\bcapture\b|\bself-refreshing\b)/i;
const FINITE_DESC = /^(wait|watch|poll)\b|\buntil\b|\bthen\b/i;
const HOOK_WATCHDOG_MS = 4000;
const MARKER_FRESH_MS = 3 * 60 * 1000;
const LOG_MAX_BYTES = 512 * 1024;
const TITLE_MAX_CHARS = 80;
const SCAN_CHUNK_BYTES = 1 << 20;
/** Never read more than this much of a transcript looking for the last human prompt. */
const SCAN_MAX_BYTES = 32 << 20;
/** Claude Code waits for the hook: give the transcript scan at most this long. */
const SCAN_TIME_BUDGET_MS = 1500;
/** Title-only scans (permission, question) read in small steps: the title is usually near the end. */
const TITLE_ONLY_CHUNK_BYTES = 64 << 10;
/** Keep looking for a chat title for at most this much transcript. */
const TITLE_SCAN_MAX_BYTES = 8 << 20;
/**
 * Any /goal status inside the scan window above is found anyway; this much
 * more is read for a goal set before the user's latest message (its last
 * status sits just before that message). Counted in lines actually read, not
 * in chunks: a whole chunk counted up front once hid a goal 71 KB back.
 * A goal further back is not missed for good: the confirmation also waits for
 * the Stop hooks (the goal check is one) to finish, see runConfirm.
 */
const GOAL_SCAN_MAX_BYTES = 256 << 10;
/**
 * A milliseconds setting from the environment (tests shorten the waits); 0 is
 * a real value.
 * @param {string} name @param {number} fallback
 */
function envMs(name, fallback) {
  const raw = process.env[name];
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
}
/**
 * A finish rings only after the chat has stayed quiet this long. Replayed on
 * 3,873 real Stops (audit 2026-12-18): chats that "finished" and went on
 * within seconds (a report queued as the turn ended, a /goal or other Stop
 * hook making Claude go on, an automatic retry) were 86 of 196 false rings;
 * waiting 15 s removes them and loses no ring the user needed. A ring the user
 * would have answered within 15 s is not needed: they are at the chat.
 */
const CONFIRM_MS = envMs('CLAUDE_NOTIFIER_CONFIRM_MS', 15 * 1000);
/**
 * Waits for something that is known to be coming: /goal's evaluator judges
 * each Stop in parallel with this hook (verdict 1.9-21.3 s after the turn
 * ended, p50 5.7 s, 164 real verdicts), and a report queued as the turn ended
 * starts the next turn (0-8 s). Ring anyway after this: late rather than never.
 */
const LONG_CONFIRM_MS = envMs('CLAUDE_NOTIFIER_LONG_CONFIRM_MS', 60 * 1000);
const CONFIRM_POLL_MS = envMs('CLAUDE_NOTIFIER_CONFIRM_POLL_MS', 1000);
/**
 * Longest wait for this Stop's hooks to finish (its stop_hook_summary). The
 * slowest real /goal verdict took 21.3 s; older Claude Desktop sometimes wrote
 * no summary at all, so this is not the 60 s wait.
 */
const HOOKS_CONFIRM_MS = envMs('CLAUDE_NOTIFIER_HOOKS_CONFIRM_MS', 30000);
/** After Stop hooks that finish late, how long to watch for Claude going on. */
const CONFIRM_SETTLE_MS = envMs('CLAUDE_NOTIFIER_CONFIRM_SETTLE_MS', 2000);
/** Read at most this much new transcript per look (a new turn shows in its first lines). */
const CONFIRM_READ_MAX_BYTES = 4 << 20;
/** /goal arguments that clear the goal (goal docs: "clear" and its aliases). */
const GOAL_CLEAR_ARGS = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel']);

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
function taskType(task) {
  return String(task?.type ?? '').trim().toLowerCase();
}

/** @param {BackgroundTask} task */
function isShellLike(task) {
  return SHELL_LIKE_TYPES.has(taskType(task));
}

/**
 * A shell that runs until someone stops it (dev server, watcher, endless
 * loop), judged by its description and command. Monitors never count.
 * @param {BackgroundTask} task
 */
function isOpenEndedShell(task) {
  const type = taskType(task);
  if (!SHELL_LIKE_TYPES.has(type) || type === 'monitor' || type.startsWith('monitor_')) return false;
  const description = String(task.description ?? '');
  const command = String(task.command ?? '');
  if (/^wait\b/i.test(description)) return false;
  return SERVER_CMD.test(command) || SERVER_DESC.test(description) || LOOP_DESC.test(description) ||
    (LOOP_CMD.test(command) && !FINITE_DESC.test(description));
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
  // stop_hook_active (a blocking Stop hook such as /goal made Claude go on)
  // is decided like any other Stop: this hook never blocks, so it cannot
  // loop, and the Stop after the last continuation is the run's real end.
  // That is safe only with the confirmation (confirmPlan): without its wait,
  // continued Stops ring: 120 more false rings than 99.1.3 in the replay.
  const tasks = payload?.background_tasks;
  if (!Array.isArray(tasks)) {
    // Older Claude Code builds do not report background work, and newer ones
    // leave it out when their task registry is unreachable. Behave like the
    // original notifier rather than going silent.
    return { verdict: 'finished', reason: 'no background_tasks in payload (older Claude Code, or task registry unreachable)', ...empty };
  }
  const inFlight = tasks.filter((t) => t && typeof t === 'object' && isInFlight(t) && !IGNORED_TYPES.has(taskType(t)));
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
  // unexpected transcript can never mute a chat behind a dev server; and not
  // even then when they never end by themselves (servers, watchers).
  const shells = inFlight.filter(isShellLike);
  const freshShells = shells.filter((t) => isFresh(t) && !isOpenEndedShell(t));
  const leftRunning = shells.filter((t) => isFresh(t) && isOpenEndedShell(t));
  const oldShells = shells.filter((t) => !isFresh(t) || isOpenEndedShell(t));
  const all = { agents, oldAgents, freshShells, oldShells };

  if (agents.length > 0) {
    return { verdict: 'working', reason: `${plural(agents.length, 'background agent')} still running`, ...all };
  }
  if (freshShells.length > 0) {
    return { verdict: 'working', reason: `${plural(freshShells.length, 'background shell')} started for this request still running`, ...all };
  }
  const earlierShells = oldShells.length - leftRunning.length;
  const earlier = [
    oldAgents.length ? plural(oldAgents.length, 'agent') : '',
    earlierShells ? plural(earlierShells, 'shell') : '',
  ].filter(Boolean).join(' and ');
  const notes = [
    earlier ? `${earlier} from an earlier request still running` : '',
    leftRunning.length ? `${plural(leftRunning.length, 'server or watcher')} left running` : '',
  ].filter(Boolean).join('; ');
  return { verdict: 'finished', reason: notes ? `finished (${notes})` : 'finished', ...all };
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
 * (README "Evidence") and in Claude Code 2.1.351's own origin enum. Origins
 * not listed here count as human, so an origin Claude Code adds later makes
 * the notifier ring rather than go quiet. People reaching the chat another
 * way (voice-call, channel, slack-ping) stay human on purpose.
 */
const NON_HUMAN_ORIGIN_KINDS = new Set(['task-notification', 'peer', 'coordinator', 'plugin', 'observer', 'observer-activity', 'auto-continuation', 'scheduled', 'cron', 'system', 'hook', 'wakeup', 'loop']);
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
  // /loop and ScheduleWakeup prompts (meta entries, no origin).
  if (typeof o.wakeupSource === 'string' && o.wakeupSource) return true;
  return o.promptSource === 'system';
}

/**
 * Who started a turn, from its turn-level `turnOrigin` field (the same value
 * on every entry of the turn in all 1,780 turns checked); null if unknown.
 * @param {unknown} turnOrigin
 * @returns {'human'|'wake'|null}
 */
function turnOriginKind(turnOrigin) {
  if (typeof turnOrigin !== 'string') return null;
  if (turnOrigin === 'human') return 'human';
  return NON_HUMAN_TURN_ORIGINS.has(turnOrigin) ? 'wake' : null;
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
 * persistent} — no status field), workflows (taskId), and a finished agent
 * revived by SendMessage (resumedAgentId / revivedAgentId: it then works for
 * the request that revived it). Only ids that also show up in
 * background_tasks are ever consulted, so collecting generously is safe.
 * @param {any} o
 * @returns {string[]}
 */
function launchedTaskIds(o) {
  if (!o || o.isSidechain) return [];
  const r = o.toolUseResult;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
  // SendMessage to an agent that is still running queues the message for it
  // ({queuedForAgent: true, pin: {id: <agent id>}}): it now also works for
  // this request, and its report will wake the chat.
  const messaged = r.queuedForAgent === true ? r.pin?.id : undefined;
  return [r.backgroundTaskId, r.taskId, r.agentId, r.shellId, r.resumedAgentId, r.revivedAgentId, messaged]
    .filter((x) => typeof x === 'string' && x.length > 0);
}

/**
 * Background-task reports in a queued prompt: one key per task id, telling a
 * task's final report (has <status>) from a monitor event (has none).
 * @param {unknown} content a queue-operation's content or a queued prompt
 * @returns {string[]}
 */
function notificationKeys(content) {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '';
  if (!text.includes('<task-notification>')) return [];
  const suffix = text.includes('<status>') ? ':final' : ':event';
  return [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map((m) => `${m[1]}${suffix}`);
}

/**
 * The state of the chat's /goal from one transcript entry, or null when the
 * entry says nothing about it. 'pending' = set and not yet resolved.
 * @param {any} o
 * @returns {{state: 'pending'|'met'|'failed'|'cleared', at: string}|null}
 */
function goalState(o) {
  if (!o || o.isSidechain) return null;
  const at = String(o.timestamp ?? '');
  if (o.type === 'attachment' && o.attachment?.type === 'goal_status') {
    const a = o.attachment;
    return { state: a.met === true ? 'met' : a.failed === true ? 'failed' : 'pending', at };
  }
  if (o.type !== 'user' || o.toolUseResult) return null;
  const text = entryText(o);
  if (text === null || !text.includes('<command-name>/goal</command-name>')) return null;
  const args = ((text.match(/<command-args>([\s\S]*?)<\/command-args>/) ?? [])[1] ?? '').trim();
  if (!args) return null; // "/goal" alone only shows the status
  return { state: GOAL_CLEAR_ARGS.has(args.toLowerCase()) ? 'cleared' : 'pending', at };
}

/**
 * @typedef {{freshIds: Set<string>, foundHumanPrompt: boolean, turnStart: 'human'|'wake'|null, ownTurnOrigin: 'human'|'wake'|null,
 *   goal: {state: 'pending'|'met'|'failed'|'cleared', at: string}|null, queuedWake: boolean, tail: {done: boolean, consumed: Set<string>},
 *   size: number, customTitle: string|null, aiTitle: string|null, lastPrompt: string|null, bytesScanned: number, bytesVisited: number,
 *   linesAfterAiTitle: number, outOfTime: boolean, sawStopSummary: boolean, endTurnsSeen: number, lastEndTurnId: string|null, group: {id: string, kind: 'human'|'wake'|null}|null}} TranscriptScan
 *
 * queuedWake: a background task's report was queued after the turn's last
 * user entry and not taken in, so it starts the next turn right after this
 * Stop. size: the transcript's size when scanned (what came after is new).
 * bytesVisited: the lines actually read (bytesScanned counts whole chunks).
 * sawStopSummary: the previous Stop of this chat recorded a stop_hook_summary
 * (written once its hooks had run), so the confirmation can wait for this
 * Stop's. A summary somewhere further back is not enough: Claude Desktop
 * 2.1.170 to 2.1.260 wrote one only now and then (176 replayed Stops would
 * have waited 60 s for nothing). endTurnsSeen: the turn-ending replies read
 * so far, newest first (the first is this Stop's).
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
 * @param {{promptId?: string, chunkBytes?: number, maxBytes?: number, titleMaxBytes?: number, goalMaxBytes?: number, timeBudgetMs?: number}} [opts]
 *   promptId: the Stop payload's prompt_id; finds what started this turn.
 * @returns {TranscriptScan}
 */
function scanTranscript(file, opts = {}) {
  const chunkBytes = opts.chunkBytes ?? SCAN_CHUNK_BYTES;
  const maxBytes = opts.maxBytes ?? SCAN_MAX_BYTES;
  const titleMaxBytes = opts.titleMaxBytes ?? TITLE_SCAN_MAX_BYTES;
  const goalMaxBytes = opts.goalMaxBytes ?? GOAL_SCAN_MAX_BYTES;
  const deadline = Date.now() + (opts.timeBudgetMs ?? SCAN_TIME_BUDGET_MS);
  /** @type {TranscriptScan} */
  const result = {
    freshIds: new Set(), foundHumanPrompt: false, turnStart: null, ownTurnOrigin: null, goal: null, queuedWake: false,
    tail: { done: false, consumed: new Set() }, size: 0,
    customTitle: null, aiTitle: null, lastPrompt: null, bytesScanned: 0, bytesVisited: 0, linesAfterAiTitle: 0, outOfTime: false,
    sawStopSummary: false, endTurnsSeen: 0, lastEndTurnId: null, group: null,
  };
  const fd = fs.openSync(file, 'r');
  try {
    result.size = fs.fstatSync(fd).size;
    let pos = result.size;
    /** @type {Buffer} bytes of an incomplete line carried to the next (earlier) chunk */
    let carry = Buffer.alloc(0);
    const wantMore = () => {
      const needPrompt = !result.foundHumanPrompt && result.bytesScanned < maxBytes;
      const needTitle = result.customTitle === null && result.bytesScanned < titleMaxBytes &&
        (result.aiTitle === null || result.linesAfterAiTitle < CUSTOM_TITLE_LOOKBEHIND_LINES);
      // Lines read, not chunks; the second bound stops one huge line from
      // pulling in chunk after chunk.
      const needGoal = result.goal === null && result.bytesVisited < goalMaxBytes && result.bytesScanned < goalMaxBytes + chunkBytes;
      return needPrompt || needTitle || needGoal;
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
        result.bytesVisited += lines[i].length + 1;
        visitLine(lines[i], result, opts.promptId);
        if (!wantMore()) break;
      }
    }
    // At the start of the file the earliest turn is complete too.
    if (pos === 0 && result.group && !result.foundHumanPrompt) closeTurn(result, opts.promptId);
  } finally {
    fs.closeSync(fd);
  }
  // The turn's own turnOrigin is the turn-level answer; its first entry is
  // the fallback for transcripts that do not record it.
  if (result.ownTurnOrigin) result.turnStart = result.ownTurnOrigin;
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

/**
 * Did the previous Stop record a summary? Read newest first, a main-thread
 * stop_hook_summary seen before the second turn-ending reply belongs to it
 * (or to this turn's own continuations).
 * @param {string} line @param {TranscriptScan} result
 */
function visitStopMarks(line, result) {
  const summary = line.includes('"subtype":"stop_hook_summary"');
  const endTurn = !summary && line.includes('"stop_reason":"end_turn"') && line.includes('"type":"assistant"');
  if (!summary && !endTurn) return;
  if (line.includes('"isSidechain":true')) return;
  if (summary) { result.sawStopSummary = true; return; }
  let id = null;
  try { id = JSON.parse(line)?.message?.id ?? null; } catch { return; }
  // One reply can be written as several lines (thinking, then text).
  if (id !== null && id === result.lastEndTurnId) return;
  result.lastEndTurnId = id;
  result.endTurnsSeen++;
}

/** @param {string} line @param {TranscriptScan} result @param {string} [promptId] */
function visitLine(line, result, promptId) {
  if (line.length < 2) return;
  if (!result.tail.done) visitTail(line, result);
  if (result.aiTitle !== null) result.linesAfterAiTitle++;
  if (result.endTurnsSeen < 2) visitStopMarks(line, result);
  const maybeTitle = line.includes('"custom-title"') || line.includes('"ai-title"') || line.includes('"last-prompt"');
  const maybeLaunch = !result.foundHumanPrompt && line.includes('"toolUseResult"') &&
    (line.includes('"taskId"') || line.includes('"agentId"') || line.includes('"backgroundTaskId"') || line.includes('"shellId"') ||
      line.includes('"resumedAgentId"') || line.includes('"queuedForAgent"'));
  const maybePrompt = !result.foundHumanPrompt && !line.includes('"toolUseResult"') && line.includes('"type":"user"');
  const maybeOwnTurn = !!promptId && result.ownTurnOrigin === null && line.includes('"turnOrigin"') && line.includes(promptId);
  const maybeGoal = result.goal === null && (line.includes('"goal_status"') || line.includes('<command-name>/goal</command-name>'));
  if (!maybeTitle && !maybeLaunch && !maybePrompt && !maybeOwnTurn && !maybeGoal) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  // Read backwards, the first goal entry seen is the latest state.
  if (maybeGoal) result.goal = goalState(o);
  if (maybeOwnTurn && o.type === 'user' && !o.isSidechain && o.promptId === promptId) {
    result.ownTurnOrigin = turnOriginKind(o.turnOrigin);
  }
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
 * The turn's tail: what Claude Code wrote after the turn's last user entry
 * (its last tool result or its prompt), read newest first. A background
 * task's report queued there and not taken in (no "remove", not delivered as
 * a queued_command) starts the next turn right after this Stop: 31 of the 33
 * real "finished, then woke 0-8 s later" rings had one (audit 2026-12-18).
 * @param {string} line @param {TranscriptScan} result
 */
function visitTail(line, result) {
  const maybeUser = line.includes('"type":"user"');
  if (!maybeUser && !line.includes('<task-notification>')) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (!o || o.isSidechain) return;
  if (o.type === 'user') {
    result.tail.done = true;
    return;
  }
  const { consumed } = result.tail;
  if (o.type === 'queue-operation') {
    const keys = notificationKeys(o.content);
    if (o.operation === 'enqueue') {
      if (keys.some((k) => !consumed.has(k))) result.queuedWake = true;
    } else {
      for (const k of keys) consumed.add(k);
    }
  } else if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
    for (const k of notificationKeys(o.attachment.prompt)) consumed.add(k);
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

/**
 * PIDs of old (<= 99.0.0) extension windows: marker names that are exactly a
 * number. Other names there (our "<pid>.keep") are not windows.
 * @param {ReturnType<typeof pathsFor>} p
 * @returns {number[]}
 */
function legacyMarkerPids(p) {
  let names = [];
  try { names = fs.readdirSync(p.legacyActive); } catch { return []; }
  return names.filter((name) => /^\d+$/.test(name)).map((name) => Number.parseInt(name, 10));
}

/** @param {ReturnType<typeof pathsFor>} p */
function legacyExtensionAlive(p) {
  return legacyMarkerPids(p).some((pid) => isPidAlive(pid) && isVsCodeProcess(p, pid));
}

/**
 * Is any old window's process alive? Liveness only, never `tasklist` (which
 * can time out): this guards deleting the old markers, and deleting a live
 * window's marker would let its shutdown tear everything down early.
 * @param {ReturnType<typeof pathsFor>} p
 */
function legacyMarkerAlive(p) {
  return legacyMarkerPids(p).some(isPidAlive);
}

/**
 * Claude Notifier <= 99.0.0 tears down shared state when its LAST window
 * closes or reloads: it strips every settings.json hook containing
 * "claude-notifier" (ours included) and deletes the hook scripts; and if
 * settings.json cannot be parsed at that instant (another program mid-write)
 * it rewrites the whole file as "{}". It skips all of that while ANOTHER live
 * PID is listed in its marker folder (names read with parseInt). So while an
 * old window runs, list VS Code's main process there as "<pid>.keep": it
 * outlives every window's extension host. The new extension removes the
 * folder once no old window is left.
 * @param {ReturnType<typeof pathsFor>} p
 * @param {string|undefined} [vscodePid] VS Code's main process (VSCODE_PID)
 */
function holdOffLegacyTeardown(p, vscodePid = process.env.VSCODE_PID) {
  const pid = Number.parseInt(String(vscodePid ?? ''), 10);
  if (!isPidAlive(pid) || !legacyMarkerAlive(p)) return false;
  const keep = path.join(p.legacyActive, `${pid}.keep`);
  try {
    if (!fs.existsSync(keep)) fs.writeFileSync(keep, '');
    return true;
  } catch {
    return false;
  }
}

/**
 * Claude Code's live-session registry (~/.claude/sessions/<pid>.json): the
 * chat's process and the folder it was launched in, which stays put when a
 * Bash `cd` moves the payload's cwd.
 * @param {ReturnType<typeof pathsFor>} p @param {string} sessionId
 * @returns {{pid: number, cwd: string} | null}
 */
function sessionRegistryEntry(p, sessionId) {
  if (!sessionId) return null;
  const dir = path.join(path.dirname(path.dirname(p.dir)), 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (o?.sessionId === sessionId) {
        return { pid: Number(o.pid) || Number.parseInt(name, 10), cwd: typeof o.cwd === 'string' ? o.cwd : '' };
      }
    } catch { /* being rewritten */ }
  }
  return null;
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
  // A turn that ended on an API error: the chat has stopped, like a finish.
  stopped: { key: 'taskCompleted', win: 'C:\\Windows\\Media\\tada.wav', mac: 'Hero' },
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
 * A PowerShell expression for this exact text. Chat titles are free text, and
 * PowerShell ends a '...' string at typographic quotes too (‘ ’ ‚ ‛), so
 * escaping only ' let a title like "the user’s app" break the script. The text
 * travels as base64 UTF-8 instead, which needs no escaping at all.
 * @param {string} text
 */
function psLiteral(text) {
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`;
}

/**
 * The PowerShell that plays a sound and/or shows a tray balloon (Windows).
 * @param {{soundPath: string, heading: string, body: string, wantSound: boolean, wantPopup: boolean}} o
 */
function windowsNotifyScript(o) {
  const parts = [];
  if (o.wantSound) parts.push(`$s=${psLiteral(o.soundPath)}; if(Test-Path -LiteralPath $s){(New-Object Media.SoundPlayer $s).PlaySync()}else{[console]::Beep(800,300)}`);
  if (o.wantPopup) parts.push(`Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(4000,${psLiteral(o.heading)},${psLiteral(o.body)},[System.Windows.Forms.ToolTipIcon]::None); Start-Sleep -Milliseconds 4500; $n.Dispose()`);
  return parts.join('; ');
}

/**
 * @param {ReturnType<typeof pathsFor>} p
 * @param {'finished'|'permission'|'question'|'stopped'} kind
 * @param {string} heading
 * @param {string} body
 * @param {{soundOnly?: boolean}} [opts] soundOnly: someone else shows the popup
 */
function terminalFallback(p, kind, heading, body, opts = {}) {
  const { level, sound } = eventConfig(p, kind);
  const wantSound = level === 'sound+popup' || level === 'sound';
  const wantPopup = !opts.soundOnly && (level === 'sound+popup' || level === 'popup');
  const soundPath = resolveSound(sound, kind);
  if (process.env.CLAUDE_NOTIFIER_DRY_RUN === '1') return { dryRun: true, wantSound, wantPopup, soundPath };
  if (process.platform === 'win32') {
    const script = windowsNotifyScript({ soundPath, heading, body, wantSound, wantPopup });
    if (!script) return { wantSound, wantPopup, soundPath };
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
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
 * @param {'stop'|'stop-failure'|'permission'|'question'} hook
 * @param {any} payload
 * @param {ReturnType<typeof pathsFor>} [p]
 */
function buildEvent(hook, payload, p = pathsFor()) {
  const transcriptPath = typeof payload?.transcript_path === 'string' ? payload.transcript_path : '';
  /** @type {TranscriptScan|null} */
  let scan = null;
  let scanError = null;
  if (transcriptPath) {
    const promptId = typeof payload?.prompt_id === 'string' && payload.prompt_id ? payload.prompt_id : undefined;
    // Only a Stop needs the turn and the /goal. Claude Code waits for the
    // permission and question hooks before showing its dialog, so those read
    // just enough for the title.
    const opts = hook === 'stop' ? { promptId } : { maxBytes: 0, goalMaxBytes: 0, chunkBytes: TITLE_ONLY_CHUNK_BYTES };
    try { scan = scanTranscript(transcriptPath, opts); } catch (e) { scanError = String(/** @type {any} */ (e)?.message ?? e); }
  }
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : '';
  const sessionId = typeof payload?.session_id === 'string' ? payload.session_id : '';
  const registry = sessionRegistryEntry(p, sessionId);
  const common = {
    v: EVENT_VERSION,
    ts: Date.now(),
    sessionId,
    cwd,
    // Where the chat was launched (its window's folder) and its process, from
    // Claude Code's session registry: the cwd above follows Bash `cd`.
    launchCwd: registry?.cwd ?? '',
    claudePid: registry?.pid ?? 0,
    transcriptPath,
    title: chatTitle(scan, cwd),
  };
  if (hook === 'stop-failure') {
    // StopFailure runs INSTEAD of Stop when the turn ends on an API error
    // (rate limit, server error, signed out...): the chat has stopped.
    const error = typeof payload?.error === 'string' ? payload.error : '';
    return { scan, scanError, decision: null, event: { ...common, kind: 'stopped', error, reason: `stopped on an API error${error ? ` (${error})` : ''}` } };
  }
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
    if (payload?.tool_name !== 'AskUserQuestion') return { scan, scanError, decision: null, event: { ...common, kind: 'skip', reason: `not AskUserQuestion (${payload?.tool_name})` } };
    return { scan, scanError, decision: null, event: { ...common, kind: 'question', reason: 'asked a question' } };
  }
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  return { scan, scanError, decision: null, event: { ...common, kind: 'permission', reason: 'needs permission', tool } };
}

/** @param {{kind: string, title: string, tool?: string, oldShells?: unknown[]}} event */
function headlineFor(event) {
  if (event.kind === 'finished') return { heading: 'Claude finished', body: event.title };
  if (event.kind === 'stopped') return { heading: 'Claude stopped', body: event.title };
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
  const notifies = event.kind === 'finished' || event.kind === 'stopped' || event.kind === 'question' || event.kind === 'permission';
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
      const word = event.kind === 'finished' || event.kind === 'stopped' ? 'done' : event.kind === 'question' ? 'question' : 'input';
      fs.writeFileSync(p.legacySignal, `${word} ${Math.floor(Date.now() / 1000)}`);
      if (word === 'done' || isMuted(p)) return `sent to old extension window (${word})`;
      // For questions and permission the old window shows only a toast: its
      // own PowerShell hooks used to play the sound, and those now forward
      // here. Play it, or these would be silent until the window reloads.
      const { heading, body } = headlineFor(event);
      const r = terminalFallback(p, event.kind, heading, body, { soundOnly: true });
      return `sent to old extension window (${word}) + sound here${r.dryRun ? ` (dry run: sound=${r.wantSound})` : ''}`;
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

// ---------------------------------------------------------------------------
// Confirming a finish: the Stop hook hands a finish to a detached process
// (confirm.js) that waits until the chat has stayed quiet, then rings. Claude
// Code waits for this hook, so the waiting cannot happen here.
// ---------------------------------------------------------------------------

/**
 * How to confirm this event before ringing it; null = ring now.
 * quietMs: the chat must stay quiet this long. waitMs: the longest wait.
 * hooks: also wait for this Stop's stop_hook_summary (written once every Stop
 * hook has run, the /goal check included, and after its verdict), because the
 * chat records one. A goal the scan did not see is still waited for that way.
 * @param {any} event @param {any} payload @param {TranscriptScan|null} scan
 * @returns {{fromByte: number, quietMs: number, waitMs: number, waitFor: ''|'goal'|'queued report', hooks: boolean}|null}
 */
function confirmPlan(event, payload, scan) {
  if (CONFIRM_MS <= 0 || !scan || !event.transcriptPath) return null;
  if (event.kind !== 'finished' && event.kind !== 'stopped') return null;
  // Claude Code judges a /goal only at a turn end with no background work
  // running (goal docs, "Background work defers evaluation").
  const tasks = Array.isArray(payload?.background_tasks) ? payload.background_tasks : [];
  const busy = tasks.some((t) => t && typeof t === 'object' && isInFlight(t) && !IGNORED_TYPES.has(taskType(t)));
  const goalJudged = event.kind === 'finished' && scan.goal?.state === 'pending' && !busy;
  const queued = event.kind === 'finished' && scan.queuedWake;
  /** @type {''|'goal'|'queued report'} */
  const waitFor = goalJudged ? 'goal' : queued ? 'queued report' : '';
  const hooks = event.kind === 'finished' && scan.sawStopSummary === true;
  const waitMs = Math.max(CONFIRM_MS, waitFor ? LONG_CONFIRM_MS : hooks ? HOOKS_CONFIRM_MS : 0);
  return { fromByte: scan.size, quietMs: CONFIRM_MS, waitMs, waitFor, hooks };
}

/**
 * Start the detached confirmation. Returns what was done, for the log.
 * @param {ReturnType<typeof pathsFor>} p @param {any} event
 * @param {NonNullable<ReturnType<typeof confirmPlan>>} plan
 */
function startConfirm(p, event, plan) {
  const script = path.join(__dirname, 'confirm.js');
  if (!fs.existsSync(script)) return `${dispatch(p, event)} (no confirm.js: rang at once)`;
  const job = Buffer.from(JSON.stringify({ dir: p.dir, event, ...plan }), 'utf8').toString('base64');
  try {
    // Detached, hidden, no shared pipes: Claude Code sees this hook end now,
    // and no console window opens.
    const child = spawn(process.execPath, [script, job], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* reported by the missing confirm line in the log */ });
    child.unref();
  } catch (e) {
    return `could not start the confirmation (${/** @type {any} */ (e)?.message ?? e}); ${dispatch(p, event)}`;
  }
  const also = [plan.waitFor && `the ${plan.waitFor}`, plan.hooks && 'the Stop hooks'].filter(Boolean).join(' and ');
  return `confirming: rings after ${Math.round(plan.quietMs / 1000)} s quiet${also ? ` (waiting for ${also}, up to ${Math.round(plan.waitMs / 1000)} s)` : ''}`;
}

/**
 * What one new transcript line says about the chat after the Stop.
 * Claude Code writes housekeeping after every Stop (queue-operation,
 * last-prompt, ai-title, attachments): none of it counts. Its
 * stop_hook_summary says the Stop hooks have all run ('hooks done'); a /goal
 * verdict is always written before it (1,128 December Stops, no exception).
 * @param {string} line
 * @returns {'went on'|'goal not met'|'goal done'|'hooks done'|null}
 */
function judgeNewLine(line) {
  const turnLine = line.includes('"type":"user"') || line.includes('"type":"assistant"');
  if (!turnLine && !line.includes('"goal_status"') && !line.includes('"stop_hook_summary"')) return null;
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  if (!o || o.isSidechain) return null;
  if (o.type === 'user' || o.type === 'assistant') return 'went on';
  if (o.type === 'attachment' && o.attachment?.type === 'goal_status') {
    return o.attachment.met === true || o.attachment.failed === true ? 'goal done' : 'goal not met';
  }
  if (o.type === 'system' && o.subtype === 'stop_hook_summary') return 'hooks done';
  return null;
}

/**
 * Reads what a transcript gains after a byte offset, whole lines only.
 * @param {string} file @param {number} fromByte
 */
function transcriptFollower(file, fromByte) {
  let offset = fromByte;
  let carry = Buffer.alloc(0);
  /** @type {number|null} when this Stop's hooks were seen to be done */
  let hooksDoneAt = null;
  return {
    hooksDoneAt: () => hooksDoneAt,
    /** @returns {'went on'|'goal not met'|'goal done'|null} the first thing that settles it, if any */
    look() {
      let fd;
      try { fd = fs.openSync(file, 'r'); } catch { return null; }
      try {
        const size = fs.fstatSync(fd).size;
        if (size < offset) {
          // Rewritten or cut: nothing after the Stop can be told apart.
          offset = size;
          carry = Buffer.alloc(0);
          return null;
        }
        const length = Math.min(size - offset, CONFIRM_READ_MAX_BYTES);
        if (length === 0) return null;
        const chunk = Buffer.alloc(length);
        fs.readSync(fd, chunk, 0, length, offset);
        offset += length;
        const buf = Buffer.concat([carry, chunk]);
        const lastNl = buf.lastIndexOf(0x0a);
        carry = buf.subarray(lastNl + 1);
        if (lastNl === -1) return null;
        for (const line of buf.subarray(0, lastNl).toString('utf8').split('\n')) {
          const verdict = line.length > 1 ? judgeNewLine(line) : null;
          if (verdict === 'hooks done') { hooksDoneAt ??= Date.now(); continue; }
          if (verdict) return verdict;
        }
        return null;
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * When the confirmation stops waiting, given what it has seen so far.
 * Once this Stop's hooks are done no verdict is coming any more, so a goal
 * that was not checked (background work, a goal gone with a restart) waits
 * only the quiet time; until then a chat that records summaries waits for it.
 * @param {any} job @param {number} started @param {number} quietMs @param {number} capMs
 * @param {number|null} hooksDoneAt
 */
function confirmEndAt(job, started, quietMs, capMs, hooksDoneAt) {
  const quietEnd = started + quietMs;
  const capEnd = started + capMs;
  if (job.waitFor === 'queued report') return capEnd;
  // A Stop hook that blocks the stop makes Claude go on just after it: give
  // that a moment when the hooks finish late.
  if (hooksDoneAt !== null) return Math.min(capEnd, Math.max(quietEnd, hooksDoneAt + Math.min(CONFIRM_SETTLE_MS, quietMs)));
  return job.waitFor === 'goal' || job.hooks ? capEnd : quietEnd;
}

/**
 * Why a confirmed finish rang, for its reason and the log.
 * @param {any} job @param {string|null} seen @param {number} quietMs @param {number} capMs @param {number|null} hooksDoneMs
 */
function confirmNote(job, seen, quietMs, capMs, hooksDoneMs) {
  const s = (ms) => `${Math.round(ms / 1000)} s`;
  if (seen === 'goal done') return 'goal resolved';
  if (job.waitFor === 'queued report') return `the queued report started no turn within ${s(capMs)}`;
  if (job.waitFor === 'goal') {
    return hooksDoneMs === null ? `no goal verdict within ${s(capMs)}` : `the goal was not checked at this stop; quiet for ${s(quietMs)}`;
  }
  if (job.hooks && hooksDoneMs === null) return `the Stop hooks did not finish within ${s(capMs)}`;
  if (hooksDoneMs !== null && hooksDoneMs > quietMs) return `the Stop hooks finished after ${s(hooksDoneMs)}; quiet since`;
  return `quiet for ${s(quietMs)}`;
}

/**
 * confirm.js: wait until the chat has stayed quiet, then ring the finish.
 * @param {string} jobArg base64 JSON from startConfirm
 */
async function runConfirm(jobArg) {
  const started = Date.now();
  /** @type {any} */
  let job;
  try {
    job = JSON.parse(Buffer.from(String(jobArg), 'base64').toString('utf8'));
  } catch (e) {
    appendLog(pathsFor(), { hook: 'confirm', error: `bad job: ${/** @type {any} */ (e)?.message ?? e}` });
    return;
  }
  const p = pathsFor(job.dir);
  const event = job.event;
  const base = { hook: 'confirm', session: String(event.sessionId ?? '').slice(0, 8), title: event.title };
  try {
    const follower = transcriptFollower(event.transcriptPath, Number(job.fromByte) || 0);
    const quietMs = Number.isFinite(Number(job.quietMs)) ? Number(job.quietMs) : Number(job.waitMs);
    const capMs = Math.max(Number(job.waitMs) || 0, quietMs);
    const endAt = () => confirmEndAt(job, started, quietMs, capMs, follower.hooksDoneAt());
    let seen = follower.look();
    while (!seen && Date.now() < endAt()) {
      await sleep(Math.max(1, Math.min(CONFIRM_POLL_MS, endAt() - Date.now())));
      seen = follower.look();
    }
    const waitedMs = Date.now() - started;
    const doneAt = follower.hooksDoneAt();
    const hooksDoneMs = doneAt === null ? null : doneAt - started;
    if (seen === 'went on' || seen === 'goal not met') {
      const reason = seen === 'goal not met' ? 'goal not met: Claude goes on' : 'Claude went on (a new turn started or the turn continued)';
      appendLog(p, { ...base, kind: 'skip', reason, action: 'not rung', waitedMs, hooksDoneMs });
      return;
    }
    const note = confirmNote(job, seen, quietMs, capMs, hooksDoneMs);
    const reason = `${event.reason}; ${note}`;
    const action = dispatch(p, { ...event, ts: Date.now(), reason });
    appendLog(p, { ...base, kind: event.kind, reason, action, waitedMs, hooksDoneMs });
  } catch (e) {
    // Never lose a finish to a bug here: ring it.
    let action = '';
    try { action = dispatch(p, { ...event, ts: Date.now() }); } catch { /* nothing more to do */ }
    appendLog(p, { ...base, kind: event.kind, error: String(/** @type {any} */ (e)?.stack ?? e), action });
  }
}

/**
 * @param {'stop'|'stop-failure'|'permission'|'question'} hook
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
    const { event, decision, scanError, scan } = buildEvent(hook, payload, p);
    let keep = false;
    try { keep = holdOffLegacyTeardown(p); } catch { /* best effort */ }
    const plan = confirmPlan(event, payload, scan);
    const action = plan ? startConfirm(p, event, plan) : dispatch(p, event);
    const tasks = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
    appendLog(p, {
      hook,
      session: event.sessionId.slice(0, 8),
      title: event.title,
      kind: event.kind,
      reason: event.reason,
      action,
      ...(event.error ? { error: event.error } : {}),
      ...(keep ? { oldWindowTeardownHeld: true } : {}),
      ...(decision ? {
        agents: decision.agents.length,
        oldAgents: decision.oldAgents.length,
        freshShells: decision.freshShells.length,
        oldShells: decision.oldShells.length,
        tasks: tasks.map((t) => `${t?.type}:${t?.status}`),
        // First characters of each id: enough to find the task in the transcript.
        taskIds: tasks.map((t) => String(t?.id ?? '').slice(0, 9)),
        promptFound: scan ? scan.foundHumanPrompt : null,
        turn: scan ? scan.turnStart : null,
        ...(scan?.goal ? { goal: scan.goal.state } : {}),
        ...(scan?.queuedWake ? { queuedReport: true } : {}),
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
  legacyMarkerAlive,
  holdOffLegacyTeardown,
  sessionRegistryEntry,
  isOpenEndedShell,
  isVsCodeImage,
  writeEvent,
  buildEvent,
  dispatch,
  headlineFor,
  runHook,
  runConfirm, confirmEndAt, confirmNote,
  confirmPlan,
  judgeNewLine,
  resolveSound,
  psLiteral,
  windowsNotifyScript,
};
