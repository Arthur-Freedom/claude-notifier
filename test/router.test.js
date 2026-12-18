'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseOwner, chooseOwnerFor, describe, SessionRouter, WORKING_TTL_MS } = require('../src/router');

function fakeClock() {
  let t = 1_000_000;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
    advance(ms) {
      t += ms;
      for (const [id, x] of [...timers]) if (x.at <= t) { timers.delete(id); x.fn(); }
    },
  };
}

function setup() {
  const clock = fakeClock();
  const shown = [];
  const router = new SessionRouter({ notify: (e) => shown.push(`${e.kind}:${e.title}`), debounceMs: () => 2000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  return { clock, shown, router };
}

const ev = (kind, sessionId, extra = {}) => ({ v: 1, ts: 0, kind, sessionId, cwd: 'C:\\p', title: `chat-${sessionId}`, ...extra });

test('finished notifies once after the debounce', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('finished', 'A'));
  clock.advance(1999);
  assert.deepEqual(shown, []);
  clock.advance(1);
  assert.deepEqual(shown, ['finished:chat-A']);
});

test('working never notifies, and is listed as still working', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('working', 'A', { agents: [{ type: 'subagent' }, { type: 'subagent' }], freshShells: [{ type: 'shell' }] }));
  clock.advance(60_000);
  assert.deepEqual(shown, []);
  assert.equal(router.working().length, 1);
  assert.equal(router.working()[0].waitingOn, '2 agents + 1 shell');
});

test('finished clears the chat from the working list', () => {
  const { clock, router } = setup();
  router.handle(ev('working', 'A', { agents: [{}] }));
  router.handle(ev('finished', 'A'));
  clock.advance(2000);
  assert.equal(router.working().length, 0);
});

test('one chat still working does not swallow another chat finishing', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('finished', 'A'));
  router.handle(ev('working', 'B', { agents: [{}] }));
  clock.advance(2000);
  assert.deepEqual(shown, ['finished:chat-A']);
});

test('two chats finishing together both notify (the old global debounce kept one)', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('finished', 'A'));
  clock.advance(500);
  router.handle(ev('finished', 'B'));
  clock.advance(2000);
  assert.deepEqual(shown, ['finished:chat-A', 'finished:chat-B']);
});

test('a chat that reports again inside the debounce rings once, for the latest state', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('finished', 'A'));
  clock.advance(1000);
  router.handle(ev('working', 'A', { agents: [{}] }));
  clock.advance(5000);
  assert.deepEqual(shown, []);
});

test('question and permission notify immediately and cancel a pending finished', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('finished', 'A'));
  router.handle(ev('question', 'A'));
  router.handle(ev('permission', 'B', { tool: 'Bash' }));
  clock.advance(5000);
  assert.deepEqual(shown, ['question:chat-A', 'permission:chat-B']);
});

test('working entries expire after the TTL', () => {
  const { clock, router } = setup();
  router.handle(ev('working', 'A', { agents: [{}] }));
  clock.advance(WORKING_TTL_MS + 1);
  assert.equal(router.working().length, 0);
});

test('unknown kinds are ignored', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('skip', 'A'));
  router.handle(null);
  clock.advance(5000);
  assert.deepEqual(shown, []);
});

test('owner: the window whose workspace holds the chat folder', () => {
  const instances = [{ pid: 10, folders: ['C:\\work\\other'] }, { pid: 20, folders: ['c:\\Work\\proj'] }];
  assert.equal(chooseOwner('C:\\work\\proj\\sub', instances, true), 20);
  assert.equal(chooseOwner('C:\\work\\proj', instances, true), 20);
});

test('owner: deepest matching folder wins', () => {
  const instances = [{ pid: 10, folders: ['C:\\work'] }, { pid: 20, folders: ['C:\\work\\proj'] }];
  assert.equal(chooseOwner('C:\\work\\proj\\x', instances, true), 20);
});

test('owner: a prefix that is not a parent folder does not match', () => {
  const instances = [{ pid: 10, folders: ['C:\\work\\proj'] }, { pid: 5, folders: [] }];
  assert.equal(chooseOwner('C:\\work\\project-two', instances, true), 5);
});

test('owner: no match falls back to the lowest pid; none alive gives null', () => {
  assert.equal(chooseOwner('D:\\x', [{ pid: 30, folders: [] }, { pid: 7, folders: ['C:\\a'] }], true), 7);
  assert.equal(chooseOwner('D:\\x', [], true), null);
});

test('owner: case-sensitive paths outside Windows', () => {
  const instances = [{ pid: 1, folders: ['/Users/a/Proj'] }, { pid: 2, folders: ['/users/a/proj'] }];
  assert.equal(chooseOwner('/users/a/proj', instances, false), 2);
});

test('messages name the chat', () => {
  assert.equal(describe(ev('finished', 'A', { title: 'Fix login bug' })).message, 'Claude finished: Fix login bug');
  // Leftover shells (dev servers, monitors, the per-artifact watch Claude Code
  // keeps for hours) are noise in a notification: they never wake the chat.
  assert.equal(describe(ev('finished', 'A', { title: 'T', oldShells: [{}] })).message, 'Claude finished: T');
  assert.equal(describe(ev('permission', 'A', { title: 'T', tool: 'Bash' })).message, 'Claude needs permission: T (Bash)');
  assert.equal(describe(ev('question', 'A', { title: 'T' })).message, 'Claude has a question: T');
  assert.deepEqual(describe(ev('finished', 'A', { title: 'T' })).heading, 'Claude finished');
});

test('leftover agents are named in the finished message, leftover shells are not', () => {
  assert.equal(describe(ev('finished', 'A', { title: 'T', oldAgents: [{}, {}], oldShells: [{}] })).message,
    'Claude finished: T (2 background agents from earlier still running)');
});

// --- A turn that ended on an API error (StopFailure) -------------------------

test('an API error says the chat stopped, and why, in plain words', () => {
  const m = (error) => describe(ev('stopped', 'A', { title: 'T', error })).message;
  assert.equal(m('rate_limit'), 'Claude stopped on an error: T (rate limit)');
  assert.equal(m('server_error'), 'Claude stopped on an error: T (server error)');
  assert.equal(m('authentication_failed'), 'Claude stopped on an error: T (signed out)');
  assert.equal(m('max_output_tokens'), 'Claude stopped on an error: T (reply too long)');
  assert.equal(m('something_new'), 'Claude stopped on an error: T (something new)');
  assert.equal(m(undefined), 'Claude stopped on an error: T');
  assert.equal(describe(ev('stopped', 'A', { title: 'T' })).heading, 'Claude stopped');
});

test('a stopped chat rings once, not again on every failed wake-up, until it runs normally again', () => {
  const { clock, shown, router } = setup();
  router.handle(ev('working', 'A'));
  router.handle(ev('stopped', 'A', { error: 'rate_limit' }));
  clock.advance(2000);
  router.handle(ev('stopped', 'A', { error: 'rate_limit' }));
  clock.advance(2000);
  router.handle(ev('stopped', 'B', { error: 'rate_limit' }));
  clock.advance(2000);
  assert.deepEqual(shown, ['stopped:chat-A', 'stopped:chat-B'], 'one per chat');
  assert.deepEqual(router.working(), [], 'a stopped chat is not listed as working');
  router.handle(ev('working', 'A'));
  router.handle(ev('stopped', 'A', { error: 'rate_limit' }));
  clock.advance(2000);
  assert.deepEqual(shown, ['stopped:chat-A', 'stopped:chat-B', 'stopped:chat-A'], 'rings again after the chat ran normally');
});

test('owner: a window whose workspace lies inside the chat folder beats the fallback', () => {
  const instances = [{ pid: 3, folders: ['C:\\elsewhere'] }, { pid: 9, folders: ['C:\\work\\proj\\app'] }];
  assert.equal(chooseOwner('C:\\work\\proj', instances, true), 9);
});

// --- Window choice by launch folder; chats whose process ended (audit 2026-12-18)

test('owner: the window the chat was launched in wins, even after Bash cd moved its cwd elsewhere', () => {
  const instances = [{ pid: 3, folders: ['C:\\work\\a'] }, { pid: 9, folders: ['C:\\work\\b'] }];
  // cwd drifted to a temp folder that no window holds: the launch folder decides
  assert.equal(chooseOwnerFor({ cwd: 'D:\\tmp\\scratch', launchCwd: 'C:\\work\\b' }, instances, true), 9);
  // cwd drifted INTO another window's folder: still the launch window
  assert.equal(chooseOwnerFor({ cwd: 'C:\\work\\a\\sub', launchCwd: 'C:\\work\\b' }, instances, true), 9);
  // no registry entry (terminal chat, older Claude Code): the cwd rule as before
  assert.equal(chooseOwnerFor({ cwd: 'C:\\work\\a\\sub', launchCwd: '' }, instances, true), 3);
  // a launch folder no window holds falls back to the cwd rule too
  assert.equal(chooseOwnerFor({ cwd: 'C:\\work\\a', launchCwd: 'E:\\elsewhere' }, instances, true), 3);
});

test('a chat whose Claude process has ended no longer counts as working', () => {
  const clock = fakeClock();
  const alive = new Set([111]);
  const router = new SessionRouter({ notify: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, isAlive: (pid) => alive.has(pid) });
  router.handle(ev('working', 'A', { claudePid: 111 }));
  router.handle(ev('working', 'B', { claudePid: 222 }));
  router.handle(ev('working', 'C'));
  assert.deepEqual(router.working().map((w) => w.sessionId).sort(), ['A', 'C'], 'B\'s process is gone; C has no pid, so it is kept');
  alive.delete(111);
  assert.deepEqual(router.working().map((w) => w.sessionId), ['C']);
});
