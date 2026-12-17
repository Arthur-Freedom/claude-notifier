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

/** @param {number} n @param {string} word */
function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * The words shown to the user for an event.
 * @param {NotifierEvent} event
 * @returns {{heading: string, body: string, message: string}}
 */
function describe(event) {
  const title = event.title || 'Claude Code';
  if (event.kind === 'finished') {
    const agents = event.oldAgents?.length ?? 0;
    const shells = event.oldShells?.length ?? 0;
    const left = [agents ? plural(agents, 'background agent') : '', shells ? plural(shells, 'background shell') : ''].filter(Boolean).join(' and ');
    const note = left ? ` (${left} from earlier still running)` : '';
    return { heading: 'Claude finished', body: title, message: `Claude finished: ${title}${note}` };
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
   * }} deps
   */
  constructor(deps) {
    this.notify = deps.notify;
    this.onChange = deps.onChange ?? (() => {});
    this.debounceMs = deps.debounceMs ?? (() => 2000);
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? setTimeout;
    this.clearTimer = deps.clearTimer ?? clearTimeout;
    /** @type {Map<string, {timer: any, working: null | {title: string, agents: TaskBrief[], freshShells: TaskBrief[], at: number}}>} */
    this.sessions = new Map();
  }

  /** @param {NotifierEvent} event */
  handle(event) {
    const kinds = ['working', 'finished', 'question', 'permission'];
    if (!event || !kinds.includes(event.kind)) return;
    const key = event.sessionId || `cwd:${event.cwd}`;
    const s = this.sessions.get(key) ?? { timer: null, working: null };
    this.sessions.set(key, s);
    if (s.timer) {
      this.clearTimer(s.timer);
      s.timer = null;
    }
    if (event.kind === 'working') {
      s.working = { title: event.title, agents: event.agents ?? [], freshShells: event.freshShells ?? [], at: this.now() };
    } else if (event.kind === 'finished') {
      s.working = null;
      s.timer = this.setTimer(() => {
        s.timer = null;
        this.notify(event);
        this.onChange();
      }, Math.max(0, this.debounceMs()));
    } else {
      this.notify(event);
    }
    this.onChange();
  }

  /** Chats paused while their background work runs, newest first. */
  working() {
    const cutoff = this.now() - WORKING_TTL_MS;
    const list = [];
    for (const [sessionId, s] of this.sessions) {
      if (s.working && s.working.at >= cutoff) list.push({ sessionId, ...s.working, waitingOn: waitingOn(s.working) });
    }
    return list.sort((a, b) => b.at - a.at);
  }

  dispose() {
    for (const s of this.sessions.values()) if (s.timer) this.clearTimer(s.timer);
    this.sessions.clear();
  }
}

module.exports = { chooseOwner, describe, waitingOn, SessionRouter, WORKING_TTL_MS };
