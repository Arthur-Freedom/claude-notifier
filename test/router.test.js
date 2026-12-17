'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseOwner, describe, SessionRouter, WORKING_TTL_MS } = require('../src/router');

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
  assert.equal(describe(ev('finished', 'A', { title: 'T', oldShells: [{}] })).message, 'Claude finished: T (1 background shell from earlier still running)');
  assert.equal(describe(ev('permission', 'A', { title: 'T', tool: 'Bash' })).message, 'Claude needs permission: T (Bash)');
  assert.equal(describe(ev('question', 'A', { title: 'T' })).message, 'Claude has a question: T');
  assert.deepEqual(describe(ev('finished', 'A', { title: 'T' })).heading, 'Claude finished');
});

test('leftover agents and shells are named in the finished message', () => {
  assert.equal(describe(ev('finished', 'A', { title: 'T', oldAgents: [{}, {}], oldShells: [{}] })).message,
    'Claude finished: T (2 background agents and 1 background shell from earlier still running)');
});

test('owner: a window whose workspace lies inside the chat folder beats the fallback', () => {
  const instances = [{ pid: 3, folders: ['C:\\elsewhere'] }, { pid: 9, folders: ['C:\\work\\proj\\app'] }];
  assert.equal(chooseOwner('C:\\work\\proj', instances, true), 9);
});
