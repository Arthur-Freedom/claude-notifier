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

test('stop_hook_active is decided like any Stop: the end of a /goal run still rings', () => {
  // Claude Code sets stop_hook_active on the Stop that follows a blocking
  // Stop hook (e.g. /goal not yet met). That Stop is the run's real end.
  assert.equal(core.decideStop({ stop_hook_active: true, background_tasks: [] }, trusted()).verdict, 'finished');
  const busy = core.decideStop({ stop_hook_active: true, background_tasks: [{ id: 'a', type: 'subagent', status: 'running' }] }, trusted('a'));
  assert.equal(busy.verdict, 'working');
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

// --- Task kinds from Claude Code 2.1.351's own enum (audit 2026-12-18) -----

test('Claude Code housekeeping tasks (memory, dream, auto-mode scan) never hold a chat back or get named', () => {
  for (const type of ['dream', 'post_turn_memory', 'auto_mode_scan']) {
    const d = core.decideStop({ background_tasks: [{ id: 'h', type, status: 'running' }] }, { ...trusted('h'), turnStart: 'wake' });
    assert.equal(d.verdict, 'finished', type);
    assert.equal(d.reason, 'finished', type);
  }
});

test('raw monitor kinds are monitors, not agents', () => {
  for (const type of ['monitor_mcp', 'monitor_ws']) {
    const d = core.decideStop({ background_tasks: [{ id: 'm', type, status: 'running' }] }, { ...trusted('other'), turnStart: 'wake' });
    assert.equal(d.verdict, 'finished', type);
    assert.equal(d.oldShells.length, 1, type);
  }
});

// --- Shells that never end (missed-ring audit, 3,699 real Stops) -----------
// A dev server or watcher started for the request runs until someone stops
// it, so it never wakes the chat: holding the ring back for it meant the
// chat's real finish was never announced (23 misses, gaps up to 9.5 h).

const shell = (description, command) => ({ id: 's', type: 'shell', status: 'running', description, command });
const forThisRequest = { ...trusted('s'), turnStart: 'human' };

test('a dev server or watcher started for this request does not hold the ring back', () => {
  const openEnded = [
    shell('Start Next.js dev server (web)', 'cd web && npm run dev -- -p 3018'),
    shell('Start server (background)', 'cd D:/x/app && node bin/app.js serve'),
    shell('Serve dashboard static files on 8137', 'cd /c/x/dashboard && python -m http.server 8137'),
    shell('Restart self-refreshing capture', 'cd D:/x/backend && node capture.js'),
    shell('Run /api/health + disk probe every 15 s in background', '& "C:\\x\\probe.ps1"'),
    shell('Start gateway (local engine, 5s flush)', 'ENGINE_TIER=pro node gateway.js'),
    shell('Tail the server log', 'tail -f server.log'),
    shell('Start the preview', 'vite preview --port 4173'),
  ];
  for (const t of openEnded) {
    const d = core.decideStop({ background_tasks: [t] }, forThisRequest);
    assert.equal(d.verdict, 'finished', t.description);
    assert.equal(d.freshShells.length, 0, t.description);
    assert.equal(d.oldShells.length, 1, t.description);
  }
});

test('finite jobs that look like servers or loops still hold the ring back', () => {
  const finite = [
    shell("Wait for the archive's search server to answer again", 'bash probe-then-backtest.sh'),
    shell('Run the full restart of web server and scraper', 'bash restart-all.sh'),
    shell('Recheck standings every 5 minutes until all are back', 'bash recheck.sh'),
    shell('Watch the CI run', 'gh run watch 123 --exit-status'),
    shell('Run the test suite', 'npm test'),
    shell('Build the site', 'npm run build'),
  ];
  for (const t of finite) {
    const d = core.decideStop({ background_tasks: [t] }, forThisRequest);
    assert.equal(d.verdict, 'working', t.description);
  }
});

test('monitors started for this request keep holding the ring back (measured: 3 misses vs 13 false rings)', () => {
  const d = core.decideStop({ background_tasks: [{ id: 's', type: 'monitor', status: 'running', description: 'Watch deploy', command: 'tail -f deploy.log' }] }, forThisRequest);
  assert.equal(d.verdict, 'working');
});
