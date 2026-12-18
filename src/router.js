// @ts-check
'use strict';
/**
 * Pure routing for Claude Notifier events (no VS Code dependency, so it is
 * unit-tested directly). The hook decides WHAT happened; this module decides
 * which window speaks, keeps per-chat state, and words the message.
 */

const WORKING_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * @typedef {{type?: string, description?: string}} TaskBrief
 * @typedef {{v?: number, ts: number, kind: string, sessionId: string, cwd: string, title: string, reason?: string,
 *   launchCwd?: string, claudePid?: number, error?: string,
 *   tool?: string, agents?: TaskBrief[], oldAgents?: TaskBrief[], freshShells?: TaskBrief[], oldShells?: TaskBrief[]}} NotifierEvent
 * @typedef {{pid: number, folders: string[]}} Instance
 */

/**
 * @param {string} p
 * @param {boolean} caseInsensitive
 */
function normPath(p, caseInsensitive) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return caseInsensitive ? s.toLowerCase() : s;
}

/**
 * Which live extension window shows this event: the one whose workspace
 * contains the chat's folder (deepest folder wins); else one whose workspace
 * lies inside the chat's folder; else the lowest PID, so that exactly one
 * window speaks.
 * @param {string} cwd
 * @param {Instance[]} instances
 * @param {boolean} [caseInsensitive] true on Windows
 * @returns {number|null}
 */
function chooseOwner(cwd, instances, caseInsensitive = process.platform === 'win32') {
  if (!instances.length) return null;
  const target = normPath(cwd, caseInsensitive);
  let best = null;
  let bestLen = -1;
  for (const inst of [...instances].sort((a, b) => a.pid - b.pid)) {
    for (const folder of inst.folders ?? []) {
      const f = normPath(folder, caseInsensitive);
      if (!f) continue;
      const contains = target === f || target.startsWith(`${f}/`);
      if (contains && f.length > bestLen) {
        best = inst.pid;
        bestLen = f.length;
      }
    }
  }
  if (best !== null) return best;
  for (const inst of [...instances].sort((a, b) => a.pid - b.pid)) {
    if ((inst.folders ?? []).some((folder) => {
      const f = normPath(folder, caseInsensitive);
      return f && target && f.startsWith(`${target}/`);
    })) return inst.pid;
  }
  return Math.min(...instances.map((i) => i.pid));
}

/**
 * The window whose workspace contains this folder (deepest wins), or null.
 * @param {string} dir @param {Instance[]} instances @param {boolean} caseInsensitive
 */
function containingOwner(dir, instances, caseInsensitive) {
  const target = normPath(dir, caseInsensitive);
  if (!target) return null;
  let best = null;
  let bestLen = -1;
  for (const inst of [...instances].sort((a, b) => a.pid - b.pid)) {
    for (const folder of inst.folders ?? []) {
      const f = normPath(folder, caseInsensitive);
      if (f && (target === f || target.startsWith(`${f}/`)) && f.length > bestLen) {
        best = inst.pid;
        bestLen = f.length;
      }
    }
  }
  return best;
}

/**
 * Which window shows an event: the one the chat was LAUNCHED in (from Claude
 * Code's session registry) when a window holds that folder, because a Bash
 * `cd` moves the payload's cwd elsewhere; otherwise the cwd rule above.
 * @param {{cwd?: string, launchCwd?: string}} event
 * @param {Instance[]} instances
 * @param {boolean} [caseInsensitive] true on Windows
 * @returns {number|null}
 */
function chooseOwnerFor(event, instances, caseInsensitive = process.platform === 'win32') {
  if (!instances.length) return null;
  const launched = event.launchCwd ? containingOwner(event.launchCwd, instances, caseInsensitive) : null;
  return launched ?? chooseOwner(event.cwd ?? '', instances, caseInsensitive);
}

/** @param {number} n @param {string} word */
function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** StopFailure error types (Claude Code hooks docs) in plain words. */
const ERROR_WORDS = {
  rate_limit: 'rate limit',
  authentication_failed: 'signed out',
  oauth_org_not_allowed: 'organization not allowed',
  account_on_hold: 'account on hold',
  billing_error: 'billing problem',
  invalid_request: 'invalid request',
  model_not_found: 'model not found',
  server_error: 'server error',
  max_output_tokens: 'reply too long',
  cloud_credential_error: 'cloud credentials',
};

/** @param {string|undefined} error */
function errorWords(error) {
  if (!error || error === 'unknown') return '';
  return ERROR_WORDS[/** @type {keyof typeof ERROR_WORDS} */ (error)] ?? String(error).replace(/_/g, ' ');
}

/**
 * The words shown to the user for an event.
 * @param {NotifierEvent} event
 * @returns {{heading: string, body: string, message: string}}
 */
function describe(event) {
  const title = event.title || 'Claude Code';
  if (event.kind === 'finished') {
    // Agents from an earlier request will wake the chat again: worth saying.
    // Leftover shells (dev servers, monitors, Claude Code's own per-artifact
    // watch) never do, and named on every ring they were only noise.
    const agents = event.oldAgents?.length ?? 0;
    const note = agents ? ` (${plural(agents, 'background agent')} from earlier still running)` : '';
    return { heading: 'Claude finished', body: title, message: `Claude finished: ${title}${note}` };
  }
  if (event.kind === 'stopped') {
    const why = errorWords(event.error);
    return { heading: 'Claude stopped', body: why ? `${title} (${why})` : title, message: `Claude stopped on an error: ${title}${why ? ` (${why})` : ''}` };
  }
  if (event.kind === 'question') {
    return { heading: 'Claude has a question', body: title, message: `Claude has a question: ${title}` };
  }
  if (event.kind === 'permission') {
    const tool = event.tool ? ` (${event.tool})` : '';
    return { heading: 'Claude needs permission', body: `${title}${tool}`, message: `Claude needs permission: ${title}${tool}` };
  }
  return { heading: 'Claude', body: title, message: title };
}

/**
 * What a chat that is still working is waiting on, in a few words.
 * @param {{agents: TaskBrief[], freshShells: TaskBrief[]}} w
 */
function waitingOn(w) {
  const parts = [];
  if (w.agents.length) parts.push(plural(w.agents.length, 'agent'));
  if (w.freshShells.length) parts.push(plural(w.freshShells.length, 'shell'));
  return parts.join(' + ') || 'background work';
}

/**
 * Per-chat state machine. One instance lives in each extension window and is
 * fed only the events that window owns.
 *
 *   working    -> remember what the chat waits on; nothing is shown
 *   finished   -> notify after a short debounce, unless the same chat reports
 *                 again first; clears "working"
 *   stopped    -> (turn ended on an API error) like finished, but only once
 *                 until the chat runs normally again: while a rate limit
 *                 lasts, every agent reporting back fails the same way
 *   question / permission -> notify now; cancels a pending "finished"
 */
class SessionRouter {
  /**
   * @param {{
   *   notify: (e: NotifierEvent) => void,
   *   onChange?: () => void,
   *   debounceMs?: () => number,
   *   now?: () => number,
   *   setTimer?: (fn: () => void, ms: number) => any,
   *   clearTimer?: (t: any) => void,
   *   isAlive?: (pid: number) => boolean,
   * }} deps
   */
  constructor(deps) {
    this.notify = deps.notify;
    this.onChange = deps.onChange ?? (() => {});
    this.debounceMs = deps.debounceMs ?? (() => 2000);
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? setTimeout;
    this.clearTimer = deps.clearTimer ?? clearTimeout;
    this.isAlive = deps.isAlive ?? isPidAlive;
    /** @type {Map<string, {timer: any, stopped: boolean, working: null | {title: string, agents: TaskBrief[], freshShells: TaskBrief[], at: number, pid: number}}>} */
    this.sessions = new Map();
  }

  /** @param {NotifierEvent} event */
  handle(event) {
    const kinds = ['working', 'finished', 'stopped', 'question', 'permission'];
    if (!event || !kinds.includes(event.kind)) return;
    const key = event.sessionId || `cwd:${event.cwd}`;
    const s = this.sessions.get(key) ?? { timer: null, stopped: false, working: null };
    this.sessions.set(key, s);
    if (s.timer) {
      this.clearTimer(s.timer);
      s.timer = null;
    }
    const alreadyStopped = s.stopped;
    s.stopped = event.kind === 'stopped';
    if (event.kind === 'working') {
      s.working = { title: event.title, agents: event.agents ?? [], freshShells: event.freshShells ?? [], at: this.now(), pid: Number(event.claudePid) || 0 };
    } else if (event.kind === 'finished' || event.kind === 'stopped') {
      s.working = null;
      if (!(event.kind === 'stopped' && alreadyStopped)) {
        s.timer = this.setTimer(() => {
          s.timer = null;
          this.notify(event);
          this.onChange();
        }, Math.max(0, this.debounceMs()));
      }
    } else {
      this.notify(event);
    }
    this.onChange();
  }

  /**
   * Chats paused while their background work runs, newest first. A chat whose
   * Claude Code process has ended (the chat was closed) is not working.
   */
  working() {
    const cutoff = this.now() - WORKING_TTL_MS;
    const list = [];
    for (const [sessionId, s] of this.sessions) {
      if (!s.working || s.working.at < cutoff) continue;
      if (s.working.pid > 0 && !this.isAlive(s.working.pid)) continue;
      list.push({ sessionId, ...s.working, waitingOn: waitingOn(s.working) });
    }
    return list.sort((a, b) => b.at - a.at);
  }

  dispose() {
    for (const s of this.sessions.values()) if (s.timer) this.clearTimer(s.timer);
    this.sessions.clear();
  }
}

/** @param {number} pid */
function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {any} */ (e).code === 'EPERM'; }
}

module.exports = { chooseOwner, chooseOwnerFor, describe, waitingOn, SessionRouter, WORKING_TTL_MS };
