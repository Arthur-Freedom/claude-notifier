'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../hook/core');

const FIX = path.join(__dirname, 'fixtures');
const realStops = JSON.parse(fs.readFileSync(path.join(FIX, 'probe-stop-payloads.json'), 'utf8'));
const realTranscript = path.join(FIX, 'probe-transcript.jsonl');

/** Real Stop payloads, captured from Claude Code 2.1.351 (see README "Evidence"). */
function realStop(i) {
  return { ...realStops[i], transcript_path: realTranscript };
}

test('the real three-Stop sequence rings once, at the end (was three times)', () => {
  // 1: main chat pauses while a background agent and shell run
  // 2: the agent reported back; the shell still runs
  // 3: everything is done
  const kinds = [0, 1, 2].map((i) => core.buildEvent('stop', realStop(i)).event.kind);
  assert.deepEqual(kinds, ['working', 'working', 'finished']);
});

test('the event names the chat with the title VS Code shows', () => {
  const { event } = core.buildEvent('stop', realStop(2));
  assert.equal(event.title, 'Background sleep and agent probe');
  assert.equal(event.sessionId, realStops[2].session_id);
});

const trusted = (...ids) => ({ freshIds: new Set(ids), foundHumanPrompt: true });
const untrusted = { freshIds: new Set(), foundHumanPrompt: false };

test('a background agent started for this request means still working', () => {
  const d = core.decideStop({ background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] }, trusted('a1'));
  assert.equal(d.verdict, 'working');
  assert.match(d.reason, /1 background agent still running/);
});

test('workflows, teammates, cloud sessions and unknown task types count as agents', () => {
  for (const type of ['workflow', 'local_workflow', 'teammate', 'cloud session', 'MCP task', 'something-new']) {
    const d = core.decideStop({ background_tasks: [{ id: 'x', type, status: 'running' }] }, trusted('x'));
    assert.equal(d.verdict, 'working', type);
  }
});

test('an agent proven to come from an EARLIER request cannot mute the chat for good', () => {
  const d = core.decideStop({ background_tasks: [{ id: 'hung', type: 'subagent', status: 'running' }] }, trusted('something-else'));
  assert.equal(d.verdict, 'finished');
  assert.equal(d.oldAgents.length, 1);
  assert.match(d.reason, /1 agent from an earlier request still running/);
});

test('when the user\'s last prompt cannot be found, agents hold back but shells do not', () => {
  const tasks = [{ id: 'a', type: 'subagent', status: 'running' }];
  assert.equal(core.decideStop({ background_tasks: tasks }, untrusted).verdict, 'working');
  const shellsOnly = core.decideStop({ background_tasks: [{ id: 'b', type: 'shell', status: 'running' }] }, untrusted);
  assert.equal(shellsOnly.verdict, 'finished');
  assert.equal(shellsOnly.oldShells.length, 1);
});

test('a shell started for the current request means still working', () => {
  const d = core.decideStop({ background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] }, { freshIds: new Set(['b1']), foundHumanPrompt: true });
  assert.equal(d.verdict, 'working');
  assert.equal(d.freshShells.length, 1);
});

test('a shell left over from an earlier request (dev server) does not hold back "finished"', () => {
  const d = core.decideStop({ background_tasks: [{ id: 'old', type: 'shell', status: 'running', description: 'npm run dev' }] }, { freshIds: new Set(['other']), foundHumanPrompt: true });
  assert.equal(d.verdict, 'finished');
  assert.equal(d.oldShells.length, 1);
  assert.match(d.reason, /1 shell from an earlier request still running/);
});

test('monitors are treated like shells', () => {
  const fresh = core.decideStop({ background_tasks: [{ id: 'm', type: 'monitor', status: 'running' }] }, { freshIds: new Set(['m']), foundHumanPrompt: true });
  const old = core.decideStop({ background_tasks: [{ id: 'm', type: 'monitor', status: 'running' }] }, { freshIds: new Set(), foundHumanPrompt: true });
  assert.equal(fresh.verdict, 'working');
  assert.equal(old.verdict, 'finished');
});

test('tasks in a terminal status are not in flight', () => {
  for (const status of ['completed', 'failed', 'killed', 'stopped', 'cancelled', 'Completed']) {
    const d = core.decideStop({ background_tasks: [{ id: 'a', type: 'subagent', status }] }, { freshIds: new Set(), foundHumanPrompt: true });
    assert.equal(d.verdict, 'finished', status);
  }
});

test('a task with a missing or unknown status is assumed to be running', () => {
  for (const status of [undefined, '', 'pending', 'starting', 'queued']) {
    const d = core.decideStop({ background_tasks: [{ id: 'a', type: 'subagent', status }] }, trusted('a'));
    assert.equal(d.verdict, 'working', String(status));
  }
});

test('no background work at all means finished', () => {
  assert.equal(core.decideStop({ background_tasks: [], session_crons: [] }, { freshIds: new Set(), foundHumanPrompt: true }).verdict, 'finished');
});

test('scheduled crons do not hold back "finished"', () => {
  const d = core.decideStop({ background_tasks: [], session_crons: [{ id: 'c', schedule: '*/5 * * * *', recurring: true }] }, { freshIds: new Set(), foundHumanPrompt: true });
  assert.equal(d.verdict, 'finished');
});

test('older Claude Code without background_tasks behaves like the original notifier', () => {
  const d = core.decideStop({ hook_event_name: 'Stop' }, null);
  assert.equal(d.verdict, 'finished');
  assert.match(d.reason, /no background_tasks/);
});

test('stop_hook_active is skipped, as before', () => {
  assert.equal(core.decideStop({ stop_hook_active: true, background_tasks: [] }, null).verdict, 'skip');
});

test('if the transcript cannot be read: agents still hold back, shells lean towards notifying', () => {
  assert.equal(core.decideStop({ background_tasks: [{ id: 'a', type: 'subagent', status: 'running' }] }, null).verdict, 'working');
  assert.equal(core.decideStop({ background_tasks: [{ id: 'b', type: 'shell', status: 'running' }] }, null).verdict, 'finished');
});

test('leftover agents and shells are both named in the reason', () => {
  const d = core.decideStop({ background_tasks: [{ id: 'a', type: 'subagent', status: 'running' }, { id: 'b', type: 'shell', status: 'running' }] }, trusted());
  assert.match(d.reason, /1 agent and 1 shell from an earlier request still running/);
});

test('an unreadable transcript is reported, and the event still goes out', () => {
  const { event, scanError } = core.buildEvent('stop', { session_id: 's', cwd: 'C:\\proj\\my-app', transcript_path: path.join(os.tmpdir(), 'does-not-exist.jsonl'), background_tasks: [] });
  assert.ok(scanError);
  assert.equal(event.kind, 'finished');
  assert.equal(event.title, 'my-app');
});

test('question hook ignores tools other than AskUserQuestion', () => {
  assert.equal(core.buildEvent('question', { tool_name: 'Bash' }).event.kind, 'skip');
  assert.equal(core.buildEvent('question', { tool_name: 'AskUserQuestion' }).event.kind, 'question');
});

test('permission events carry the tool name', () => {
  const { event } = core.buildEvent('permission', { tool_name: 'Bash', session_id: 's', cwd: '/x/y' });
  assert.equal(event.kind, 'permission');
  assert.equal(event.tool, 'Bash');
});

// --- What started the turn (prompt_id -> its first transcript entry) -------
// Seen live on 2026-12-18 in a real chat: agents from an EARLIER request
// finished one by one; each woke the chat, and each wake-up rang "finished"
// although agents were still running. A turn the chat started itself is not
// an answer the user is waiting for.

const oldAgents = [
  { id: 'old1', type: 'subagent', status: 'running' },
  { id: 'old2', type: 'subagent', status: 'running' },
];

test('a turn the chat started itself (an agent reported back) waits for every agent, even from an earlier request', () => {
  const d = core.decideStop({ background_tasks: oldAgents }, { ...trusted('other'), turnStart: 'wake' });
  assert.equal(d.verdict, 'working');
  assert.equal(d.agents.length, 2);
  assert.equal(d.oldAgents.length, 0);
  assert.match(d.reason, /2 background agents still running/);
});

test('a turn the user started rings when answered, noting agents from an earlier request', () => {
  const d = core.decideStop({ background_tasks: oldAgents }, { ...trusted('other'), turnStart: 'human' });
  assert.equal(d.verdict, 'finished');
  assert.match(d.reason, /2 agents from an earlier request still running/);
});

test('a turn the chat started itself still rings past an old dev server', () => {
  const d = core.decideStop({ background_tasks: [{ id: 'dev', type: 'shell', status: 'running', command: 'npm run dev' }] }, { ...trusted('other'), turnStart: 'wake' });
  assert.equal(d.verdict, 'finished');
});

test('a wake-up turn proven by the transcript holds agents back even when the user\'s prompt was not found', () => {
  const d = core.decideStop({ background_tasks: oldAgents }, { freshIds: new Set(), foundHumanPrompt: false, turnStart: 'wake' });
  assert.equal(d.verdict, 'working');
});
