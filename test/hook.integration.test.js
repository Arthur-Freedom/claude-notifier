'use strict';
// Runs the real hook scripts as separate processes, the way Claude Code does:
// JSON on stdin, effects on disk. CLAUDE_NOTIFIER_DRY_RUN keeps the terminal
// fallback from playing sounds or showing balloons during tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const install = require('../src/install');

const FIX = path.join(__dirname, 'fixtures');
const realStops = JSON.parse(fs.readFileSync(path.join(FIX, 'probe-stop-payloads.json'), 'utf8'))
  .map((p) => ({ ...p, transcript_path: path.join(FIX, 'probe-transcript.jsonl') }));
const [PAUSED_FOR_AGENT, PAUSED_FOR_SHELL, ALL_DONE] = realStops;
const IS_WIN = process.platform === 'win32';

/** A fresh ~/.claude/hooks lookalike with the hooks installed into it. */
/** Temp folders made here; removed once every confirmer they started has ended. */
const tempRoots = [];
test.after(async () => {
  await new Promise((res) => setTimeout(res, 3500)); // longest confirm wait in this file is 3 s
  for (const r of tempRoots) fs.rmSync(r, { recursive: true, force: true });
});

function hooksRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-hooks-'));
  tempRoots.push(root);
  const dir = path.join(root, 'claude-notifier');
  install.copyHookFiles(path.join(__dirname, '..', 'hook'), dir);
  return { root, dir };
}

function runHook(dir, name, payload, input, extraEnv = {}) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(dir, `on-${name}.js`)], {
    input: input ?? JSON.stringify(payload),
    // Finishes ring at once unless a test is about the confirmation wait.
    env: { ...process.env, CLAUDE_NOTIFIER_DRY_RUN: '1', CLAUDE_NOTIFIER_CONFIRM_MS: '0', ...extraEnv },
    encoding: 'utf8',
    timeout: 15000,
  });
  return { ...r, ms: Date.now() - started };
}

function liveMarker(dir, ageMs = 0) {
  const active = path.join(dir, 'active.d');
  fs.mkdirSync(active, { recursive: true });
  const file = path.join(active, String(process.pid));
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, folders: ['C:\\proj'] }));
  if (ageMs) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
  }
}

function legacyMarker(root) {
  fs.mkdirSync(path.join(root, 'claude-notifier-active.d'), { recursive: true });
  fs.writeFileSync(path.join(root, 'claude-notifier-active.d', String(process.pid)), '');
}

const events = (dir) => {
  try {
    return fs.readdirSync(path.join(dir, 'events')).filter((n) => n.endsWith('.json')).sort()
      .map((n) => JSON.parse(fs.readFileSync(path.join(dir, 'events', n), 'utf8')));
  } catch { return []; }
};
const logLines = (dir) => fs.readFileSync(path.join(dir, 'notifier.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('with the extension running: one event per Stop, only the last one "finished"', () => {
  const { dir } = hooksRoot();
  liveMarker(dir);
  for (const p of realStops) {
    const r = runHook(dir, 'stop', p);
    assert.equal(r.status, 0, r.stderr);
  }
  const ev = events(dir);
  assert.deepEqual(ev.map((e) => e.kind), ['working', 'working', 'finished']);
  assert.equal(ev[2].title, 'Background sleep and agent probe');
  assert.equal(ev[0].agents[0].description, 'probe agent');
  assert.deepEqual(logLines(dir).map((l) => l.action), ['sent to extension', 'sent to extension', 'sent to extension']);
});

test('hook finishes fast (Claude Code waits for it at the end of every turn)', () => {
  const { dir } = hooksRoot();
  liveMarker(dir);
  const r = runHook(dir, 'stop', ALL_DONE);
  assert.equal(r.status, 0);
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
  assert.ok(logLines(dir)[0].ms < 500, `core took ${logLines(dir)[0].ms} ms`);
});

/**
 * The stand-in "old VS Code window" is this test's own node process. Its
 * process-name check is answered in advance ("yes, VS Code"), so the test does
 * not depend on how fast `tasklist` is on a busy machine.
 */
function oldWindowAnsweredYes(root, dir) {
  legacyMarker(root);
  fs.writeFileSync(path.join(dir, 'legacy-check.json'), JSON.stringify({ [process.pid]: { isCode: true, at: Date.now() } }));
}

test('old extension window still running: it is only told about real finishes', () => {
  const { root, dir } = hooksRoot();
  oldWindowAnsweredYes(root, dir);
  const signal = path.join(root, 'claude-signal');
  runHook(dir, 'stop', PAUSED_FOR_AGENT);
  runHook(dir, 'stop', PAUSED_FOR_SHELL);
  assert.equal(fs.existsSync(signal), false, 'no "done" while background work runs');
  runHook(dir, 'stop', ALL_DONE);
  assert.match(fs.readFileSync(signal, 'utf8'), /^done \d+$/);
  assert.deepEqual(events(dir), [], 'no event files without the new extension');
});

test('an old marker whose PID now belongs to another program is not mistaken for VS Code', { skip: !IS_WIN && 'process-name check is Windows-only' }, () => {
  const { root, dir } = hooksRoot();
  legacyMarker(root); // PID of node.exe, alive, but not VS Code
  runHook(dir, 'stop', ALL_DONE);
  assert.equal(logLines(dir)[0].action, 'terminal fallback (dry run: sound=true popup=true)');
  assert.equal(fs.existsSync(path.join(root, 'claude-signal')), false);
});

test('reads the image name from real tasklist output', { skip: !IS_WIN && 'tasklist is Windows-only' }, () => {
  const core = require(path.join(__dirname, '..', 'hook', 'core.js'));
  // This process's own line, fetched with a generous timeout (busy machines).
  const own = execFileSync('tasklist', ['/FI', `PID eq ${process.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(core.isVsCodeImage(own), false, `node is not VS Code: ${own}`);
  assert.equal(core.isVsCodeImage(own, path.basename(process.execPath)), true, own);
  assert.equal(core.isVsCodeImage('"Code.exe","36720","Console","1","339,012 K"\r\n'), true);
  assert.equal(core.isVsCodeImage('"Code - Insiders.exe","1","Console","1","1 K"'), false);
  assert.equal(core.isVsCodeImage('"Code-Insiders.exe","1","Console","1","1 K"'), true);
  assert.equal(core.isVsCodeImage('INFO: No tasks are running which match the specified criteria.'), false);
  assert.equal(core.isVsCodeImage(''), false);
});

test('when the process-name check cannot answer, a real finish still rings here (and that is retried soon)', { skip: !IS_WIN && 'process-name check is Windows-only' }, () => {
  // Under heavy load `tasklist` can time out. Guessing "old VS Code window"
  // sent the finish to a window that may not exist, and kept that guess for
  // 10 minutes. With no answer, ring from the hook instead.
  const { root, dir } = hooksRoot();
  legacyMarker(root); // alive; would count as VS Code if tasklist answered
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const r = spawnSync(process.execPath, [path.join(dir, 'on-stop.js')], {
    input: JSON.stringify(ALL_DONE),
    env: { ...env, PATH: '', CLAUDE_NOTIFIER_DRY_RUN: '1', CLAUDE_NOTIFIER_CONFIRM_MS: '0', CLAUDE_NOTIFIER_VSCODE_IMAGE: path.basename(process.execPath) },
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(logLines(dir)[0].action, 'terminal fallback (dry run: sound=true popup=true)');
  assert.equal(fs.existsSync(path.join(root, 'claude-signal')), false);
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'legacy-check.json'), 'utf8'));
  assert.equal(cache[process.pid].isCode, false);
  assert.equal(cache[process.pid].noAnswer, true, 'remembered as a non-answer (1 minute), not as a 10-minute "no"');
});

test('regression proof: the ORIGINAL hook rang "done" while the agent was still running', { skip: !IS_WIN && 'needs Windows PowerShell' }, () => {
  const { root } = hooksRoot();
  legacyMarker(root);
  const script = path.join(root, 'claude-notifier-on-stop.ps1');
  fs.copyFileSync(path.join(FIX, 'original-on-stop.ps1'), script);
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { input: JSON.stringify(PAUSED_FOR_AGENT), encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(root, 'claude-signal'), 'utf8'), /^done /, 'the old hook signalled "done" for a chat that was still working');
});

test('no extension (terminal use): plays only for real finishes', () => {
  const { dir } = hooksRoot();
  runHook(dir, 'stop', PAUSED_FOR_AGENT);
  runHook(dir, 'stop', ALL_DONE);
  const actions = logLines(dir).map((l) => l.action);
  assert.equal(actions[0], 'held back');
  assert.equal(actions[1], 'terminal fallback (dry run: sound=true popup=true)');
});

test('seen live: agents from an earlier request reporting back one by one ring only when the last is done', () => {
  // The user asked for research (3 agents), then asked "how is it going?".
  // That answer rings. Then each agent's report wakes the chat: the old
  // version rang every time ("finished (2 agents from earlier still running)").
  const { dir } = hooksRoot();
  const t = path.join(dir, 'chat.jsonl');
  const line = (o) => fs.appendFileSync(t, `${JSON.stringify(o)}\n`);
  const humanSays = (text, promptId) => line({ type: 'user', isSidechain: false, promptId, origin: { kind: 'human' }, turnOrigin: 'human', message: { role: 'user', content: text } });
  const agentReports = (id, promptId) => line({ type: 'user', isSidechain: false, promptId, origin: { kind: 'task-notification' }, turnOrigin: 'task_notification', promptSource: 'system', message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });
  const agent = (id) => ({ id, type: 'subagent', status: 'running', description: `research ${id}` });
  const stop = (promptId, tasks) => runHook(dir, 'stop', { session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: t, cwd: 'C:\\proj', hook_event_name: 'Stop', stop_hook_active: false, prompt_id: promptId, background_tasks: tasks, session_crons: [] });

  humanSays('research three libraries with 3 agents', 'p1');
  for (const id of ['a1', 'a2', 'a3']) line({ type: 'user', isSidechain: false, promptId: 'p1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'launched' }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: id } });
  stop('p1', [agent('a1'), agent('a2'), agent('a3')]);
  humanSays('how is it going?', 'p2');
  stop('p2', [agent('a1'), agent('a2'), agent('a3')]);
  agentReports('a1', 'p3');
  stop('p3', [agent('a2'), agent('a3')]);
  agentReports('a2', 'p4');
  stop('p4', [agent('a3')]);
  agentReports('a3', 'p5');
  stop('p5', []);

  const rang = 'terminal fallback (dry run: sound=true popup=true)';
  assert.deepEqual(logLines(dir).map((l) => [l.kind, l.action]), [
    ['working', 'held back'],
    ['finished', rang], // the answer to "how is it going?"
    ['working', 'held back'], // agent 1 of 3 reported: was a ring
    ['working', 'held back'], // agent 2 of 3 reported: was a ring
    ['finished', rang], // all done
  ]);
});

test('a stale window marker (crashed VS Code, PID reused) does not silence notifications', () => {
  const { dir } = hooksRoot();
  liveMarker(dir, 10 * 60 * 1000);
  runHook(dir, 'stop', ALL_DONE);
  assert.equal(logLines(dir)[0].action, 'terminal fallback (dry run: sound=true popup=true)');
  assert.deepEqual(events(dir), []);
});

test('muted: the terminal fallback stays quiet', () => {
  const { dir } = hooksRoot();
  fs.writeFileSync(path.join(dir, 'muted'), '');
  runHook(dir, 'stop', ALL_DONE);
  assert.equal(logLines(dir)[0].action, 'muted');
});

test('levels from config.json are honoured by the terminal fallback', () => {
  const { dir } = hooksRoot();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ taskCompleted: { level: 'popup', sound: 'Hero' } }));
  runHook(dir, 'stop', ALL_DONE);
  assert.equal(logLines(dir)[0].action, 'terminal fallback (dry run: sound=false popup=true)');
});

test('permission and question hooks produce their events', () => {
  const { dir } = hooksRoot();
  liveMarker(dir);
  runHook(dir, 'permission', { session_id: 's1', cwd: 'C:\\proj', tool_name: 'Bash' });
  runHook(dir, 'question', { session_id: 's1', cwd: 'C:\\proj', tool_name: 'AskUserQuestion' });
  runHook(dir, 'question', { session_id: 's1', cwd: 'C:\\proj', tool_name: 'Read' });
  assert.deepEqual(events(dir).map((e) => e.kind), ['permission', 'question']);
});

test('garbage on stdin: exit 0, logged, nothing sent', () => {
  const { dir } = hooksRoot();
  liveMarker(dir);
  const r = runHook(dir, 'stop', null, 'not json');
  assert.equal(r.status, 0);
  assert.match(logLines(dir)[0].error, /not JSON/);
  assert.deepEqual(events(dir), []);
});

test('the old PowerShell hook path forwards to the new hook (sessions started before the switch)', { skip: !IS_WIN && 'needs Windows PowerShell' }, () => {
  const { root, dir } = hooksRoot();
  install.writeLegacyForwarders(root, 'win32');
  liveMarker(dir);
  const script = path.join(root, 'claude-notifier-on-stop.ps1');
  // Non-ASCII in the payload must survive the PowerShell pipe.
  const payload = { ...PAUSED_FOR_AGENT, last_assistant_message: 'waiting — ✓ über' };
  for (const p of [payload, ALL_DONE]) {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { input: JSON.stringify(p), encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(events(dir).map((e) => e.kind), ['working', 'finished']);
});

test('a turn that ended on an API error rings "stopped", naming the error', () => {
  const { dir } = hooksRoot();
  const t = path.join(dir, 't.jsonl');
  fs.writeFileSync(t, `${JSON.stringify({ type: 'ai-title', aiTitle: 'CLAUDE-TEST-DELETE-ME chat' })}\n`);
  const r = runHook(dir, 'stop-failure', { session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: t, cwd: 'C:\\proj', hook_event_name: 'StopFailure', error: 'rate_limit', error_details: '429 Too Many Requests' });
  assert.equal(r.status, 0, r.stderr);
  const log = JSON.parse(fs.readFileSync(path.join(dir, 'notifier.log'), 'utf8').trim().split('\n').pop());
  assert.equal(log.hook, 'stop-failure');
  assert.equal(log.kind, 'stopped');
  assert.equal(log.error, 'rate_limit');
  assert.equal(log.title, 'CLAUDE-TEST-DELETE-ME chat');
  assert.match(log.action, /terminal fallback \(dry run: sound=true popup=true\)/);
});

// --- Confirming a finish: it rings only once the chat has stayed quiet -------
// These run the real hook, which starts the real detached confirm.js.

const jsonLine = (o) => `${JSON.stringify(o)}\n`;
const typed = (text, promptId) => ({ type: 'user', isSidechain: false, promptId, turnOrigin: 'human', origin: { kind: 'human' }, timestamp: new Date().toISOString(), message: { role: 'user', content: text } });
const said = (text) => ({ type: 'assistant', isSidechain: false, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const goalStatus = (met, extra = {}) => ({ type: 'attachment', isSidechain: false, timestamp: new Date().toISOString(), attachment: { type: 'goal_status', met, condition: 'finish it', ...extra } });
const report = (id) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`;
const stopFor = (t, extra = {}) => ({ session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: t, cwd: 'C:\\proj', hook_event_name: 'Stop', stop_hook_active: false, prompt_id: 'p1', background_tasks: [], session_crons: [], ...extra });

/** A chat whose turn just ended, plus a hooks folder with a live extension window. */
function chatJustEnded(entries = []) {
  const { dir } = hooksRoot();
  liveMarker(dir);
  const t = path.join(dir, 't.jsonl');
  fs.writeFileSync(t, [{ type: 'ai-title', aiTitle: 'CLAUDE-TEST-DELETE-ME confirm chat' }, typed('do the thing', 'p1'), ...entries, said('All done.')].map(jsonLine).join(''));
  return { dir, t };
}

/** Wait for the confirmer's log line (or give up after `ms`). */
async function confirmLine(dir, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const found = logLines(dir).find((l) => l.hook === 'confirm');
    if (found) return found;
    await new Promise((res) => setTimeout(res, 50));
  }
  return null;
}

const QUICK = { CLAUDE_NOTIFIER_CONFIRM_MS: '600', CLAUDE_NOTIFIER_LONG_CONFIRM_MS: '3000', CLAUDE_NOTIFIER_HOOKS_CONFIRM_MS: '2000', CLAUDE_NOTIFIER_CONFIRM_POLL_MS: '50' };

test('a finish rings only after the chat stayed quiet, and the hook itself returns at once', async () => {
  const { dir, t } = chatJustEnded();
  const r = runHook(dir, 'stop', stopFor(t), undefined, { ...QUICK, CLAUDE_NOTIFIER_CONFIRM_MS: '2500' });
  assert.equal(r.status, 0, r.stderr);
  // Claude Code waits for this process: the waiting happens elsewhere, and no
  // shared pipe keeps the hook "running" while it does.
  assert.ok(r.ms < 2000, `hook took ${r.ms} ms; it must not wait out the 2.5 s`);
  const hookLine = logLines(dir)[0];
  assert.equal(hookLine.kind, 'finished');
  assert.match(hookLine.action, /^confirming: rings after 3 s quiet$/);
  assert.deepEqual(events(dir), [], 'nothing rings before the wait is over');
  const c = await confirmLine(dir);
  assert.ok(c, 'the confirmer reported');
  assert.equal(c.kind, 'finished');
  assert.equal(c.action, 'sent to extension');
  assert.ok(c.waitedMs >= 2450, `rang after ${c.waitedMs} ms`);
  assert.match(c.reason, /quiet for 3 s$/);
  const ev = events(dir);
  assert.deepEqual(ev.map((e) => e.kind), ['finished']);
  assert.equal(ev[0].title, 'CLAUDE-TEST-DELETE-ME confirm chat');
});

test('a finish the chat goes on from within the wait does not ring (a queued report, a Stop hook, a retry)', async () => {
  const { dir, t } = chatJustEnded();
  runHook(dir, 'stop', stopFor(t), undefined, QUICK);
  await new Promise((res) => setTimeout(res, 150));
  // What Claude Code writes when the next turn starts: a wake prompt, then the reply.
  fs.appendFileSync(t, jsonLine({ type: 'queue-operation', operation: 'dequeue', timestamp: new Date().toISOString() }) +
    jsonLine({ type: 'user', isSidechain: false, promptId: 'p2', turnOrigin: 'task_notification', origin: { kind: 'task-notification' }, message: { role: 'user', content: report('a1') } }));
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'skip');
  assert.match(c.reason, /Claude went on/);
  assert.deepEqual(events(dir), [], 'no ring');
});

test("Claude Code's own after-Stop housekeeping never cancels a ring", async () => {
  const { dir, t } = chatJustEnded();
  runHook(dir, 'stop', stopFor(t), undefined, QUICK);
  // Seen after every real Stop (audit 2026-12-18), none of them a new turn.
  fs.appendFileSync(t, [
    { type: 'system', subtype: 'stop_hook_summary', hookCount: 1, timestamp: new Date().toISOString() },
    { type: 'last-prompt', lastPrompt: 'do the thing' },
    { type: 'ai-title', aiTitle: 'CLAUDE-TEST-DELETE-ME confirm chat' },
    { type: 'queue-operation', operation: 'enqueue', content: 'a message typed later', timestamp: new Date().toISOString() },
    { type: 'attachment', isSidechain: false, attachment: { type: 'todo_reminder' } },
    { type: 'user', isSidechain: true, message: { role: 'user', content: 'a subagent line (older Claude Code wrote them here)' } },
  ].map(jsonLine).join('') + '{"type":"assistant","half-written');
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'finished');
  assert.deepEqual(events(dir).map((e) => e.kind), ['finished']);
});

test('during a /goal a finish waits for the verdict: met rings at once, not met stays quiet', async () => {
  for (const met of [true, false]) {
    const { dir, t } = chatJustEnded([goalStatus(false, { sentinel: true })]);
    const r = runHook(dir, 'stop', stopFor(t), undefined, QUICK);
    assert.equal(r.status, 0, r.stderr);
    assert.match(logLines(dir)[0].action, /waiting for the goal/);
    assert.equal(logLines(dir)[0].goal, 'pending');
    // The evaluator's verdict lands ~6 s after the turn in reality.
    await new Promise((res) => setTimeout(res, 800));
    assert.equal(logLines(dir).find((l) => l.hook === 'confirm'), undefined, `met=${met}: still waiting past the short wait`);
    fs.appendFileSync(t, jsonLine(goalStatus(met)));
    const c = await confirmLine(dir);
    if (met) {
      assert.equal(c?.kind, 'finished');
      assert.match(c.reason, /goal resolved$/);
      assert.ok(c.waitedMs < 2500, `rang ${c.waitedMs} ms after the Stop, not at the end of the long wait`);
      assert.deepEqual(events(dir).map((e) => e.kind), ['finished']);
    } else {
      assert.equal(c?.kind, 'skip');
      assert.match(c.reason, /goal not met: Claude goes on/);
      assert.deepEqual(events(dir), []);
    }
  }
});

test('a goal verdict that never comes still rings (late rather than never)', async () => {
  const { dir, t } = chatJustEnded([goalStatus(false)]);
  runHook(dir, 'stop', stopFor(t, { stop_hook_active: true }), undefined, { ...QUICK, CLAUDE_NOTIFIER_LONG_CONFIRM_MS: '1200' });
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'finished');
  assert.match(c.reason, /no goal verdict within 1 s$/);
  assert.ok(c.waitedMs >= 1100, `waited ${c.waitedMs} ms`);
});

test('a met, failed or cleared goal is not waited for; background work defers the verdict, so neither is that', () => {
  const cases = [
    ['met', [goalStatus(false), goalStatus(true)]],
    ['failed', [goalStatus(false), goalStatus(false, { failed: true })]],
    ['cleared', [goalStatus(false), typed('<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>clear</command-args>', 'p0')]],
  ];
  for (const [state, entries] of cases) {
    const { dir, t } = chatJustEnded(entries);
    runHook(dir, 'stop', stopFor(t), undefined, { ...QUICK, CLAUDE_NOTIFIER_CONFIRM_MS: '1500' });
    const l = logLines(dir)[0];
    assert.equal(l.goal, state);
    assert.match(l.action, /^confirming: rings after 2 s quiet$/, state);
  }
  // A dev server left running from an earlier request: Claude Code skips the
  // evaluation, so no verdict is coming.
  const { dir, t } = chatJustEnded([goalStatus(false)]);
  runHook(dir, 'stop', stopFor(t, { background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'Start dev server', command: 'npm run dev' }] }), undefined, { ...QUICK, CLAUDE_NOTIFIER_CONFIRM_MS: '1500' });
  assert.match(logLines(dir)[0].action, /^confirming: rings after 2 s quiet$/);
});

// Claude Code writes a stop_hook_summary once every Stop hook has run; a
// /goal verdict always comes before it (1,128 December Stops, no exception).
const hooksDone = (extra = {}) => ({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, hookCount: 1, hookInfos: [{ command: 'node on-stop.js', durationMs: 120 }], hookErrors: [], preventedContinuation: false, stopReason: '', hasOutput: false, level: 'suggestion', timestamp: new Date().toISOString(), ...extra });
const goalHookDone = () => hooksDone({ hookCount: 2, hasOutput: true, hookInfos: [{ command: 'node on-stop.js', durationMs: 120 }, { command: 'finish it', promptText: 'finish it' }] });
const nothingYet = (dir) => assert.equal(logLines(dir).find((l) => l.hook === 'confirm'), undefined, 'still waiting');

test('a goal the scan did not see is still caught: the wait lasts until the Stop hooks are done', async () => {
  // Its last status sat megabytes back (background work defers the checks);
  // the chat records Stop summaries, so this Stop's is waited for.
  const { dir, t } = chatJustEnded([hooksDone()]);
  runHook(dir, 'stop', stopFor(t), undefined, QUICK);
  const l = logLines(dir)[0];
  assert.equal(l.goal, undefined);
  assert.equal(l.action, 'confirming: rings after 1 s quiet (waiting for the Stop hooks, up to 2 s)');
  await new Promise((res) => setTimeout(res, 1100));
  nothingYet(dir); // was: rang at 0.6 s, before the verdict
  fs.appendFileSync(t, jsonLine(goalStatus(false)) + jsonLine(goalHookDone()));
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'skip');
  assert.match(c.reason, /goal not met: Claude goes on/);
  assert.deepEqual(events(dir), []);
});

test('Stop hooks done without a goal verdict: a pending goal waits only the quiet time, not the long wait', async () => {
  // Background work, or a goal gone with a restart: Claude Code did not check it.
  const { dir, t } = chatJustEnded([hooksDone(), goalStatus(false)]);
  runHook(dir, 'stop', stopFor(t), undefined, QUICK);
  assert.match(logLines(dir)[0].action, /waiting for the goal and the Stop hooks, up to 3 s/);
  await new Promise((res) => setTimeout(res, 100));
  fs.appendFileSync(t, jsonLine(hooksDone()));
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'finished');
  assert.match(c.reason, /the goal was not checked at this stop; quiet for 1 s$/);
  assert.ok(c.waitedMs < 2000, `rang after ${c.waitedMs} ms; was the 3 s long wait`);
  assert.ok(c.hooksDoneMs >= 0 && c.hooksDoneMs < 1000, `hooks done at ${c.hooksDoneMs} ms`);
});

test('Stop hooks that finish late: rings a moment after them; never finishing: rings at their own 30 s cap, not the 60 s one', async () => {
  const late = chatJustEnded([hooksDone()]);
  runHook(late.dir, 'stop', stopFor(late.t), undefined, { ...QUICK, CLAUDE_NOTIFIER_CONFIRM_SETTLE_MS: '400' });
  await new Promise((res) => setTimeout(res, 1000));
  nothingYet(late.dir);
  fs.appendFileSync(late.t, jsonLine(hooksDone()));
  const c = await confirmLine(late.dir);
  assert.equal(c?.kind, 'finished');
  assert.match(c.reason, /the Stop hooks finished after \d s; quiet since$/);
  assert.ok(c.waitedMs >= c.hooksDoneMs + 350 && c.waitedMs < 2500, `hooks ${c.hooksDoneMs} ms, rang ${c.waitedMs} ms`);

  const never = chatJustEnded([hooksDone()]);
  // Older Claude Desktop sometimes wrote none: the hooks get their own, shorter cap.
  runHook(never.dir, 'stop', stopFor(never.t), undefined, { ...QUICK, CLAUDE_NOTIFIER_LONG_CONFIRM_MS: '60000', CLAUDE_NOTIFIER_HOOKS_CONFIRM_MS: '1200' });
  const n = await confirmLine(never.dir);
  assert.equal(n?.kind, 'finished');
  assert.match(n.reason, /the Stop hooks did not finish within 1 s$/);
  assert.ok(n.waitedMs >= 1100 && n.waitedMs < 5000, `waited ${n.waitedMs} ms`);
});

test('Stop hooks done early: the usual quiet wait, nothing longer', async () => {
  const { dir, t } = chatJustEnded([hooksDone()]);
  runHook(dir, 'stop', stopFor(t), undefined, { ...QUICK, CLAUDE_NOTIFIER_LONG_CONFIRM_MS: '5000' });
  fs.appendFileSync(t, jsonLine(hooksDone()));
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'finished');
  assert.match(c.reason, /quiet for 1 s$/);
  assert.ok(c.waitedMs >= 550 && c.waitedMs < 2000, `rang after ${c.waitedMs} ms`);
});

test('a report queued as the turn ended (not yet taken in) is waited for', async () => {
  const queued = (id) => ({ type: 'queue-operation', operation: 'enqueue', content: report(id), timestamp: new Date().toISOString() });
  // After the turn's last user entry: the report is queued, the reply streams on.
  const { dir, t } = chatJustEnded([{ type: 'user', isSidechain: false, promptId: 'p1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }, toolUseResult: { stdout: 'ok' } }, queued('b7')]);
  runHook(dir, 'stop', stopFor(t), undefined, { ...QUICK, CLAUDE_NOTIFIER_LONG_CONFIRM_MS: '1500' });
  const l = logLines(dir)[0];
  assert.equal(l.queuedReport, true);
  assert.match(l.action, /waiting for the queued report/);
  // Claude Code was busy: no turn started; ring anyway at the long wait.
  const c = await confirmLine(dir);
  assert.equal(c?.kind, 'finished');
  assert.match(c.reason, /the queued report started no turn within 2 s$/);
});

test('a queued report already taken in, or one from before the last tool result, is not waited for', () => {
  const queued = { type: 'queue-operation', operation: 'enqueue', content: report('b8'), timestamp: new Date().toISOString() };
  const removed = { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content: report('b8'), timestamp: new Date().toISOString() };
  const toolResult = { type: 'user', isSidechain: false, promptId: 'p1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }, toolUseResult: { stdout: 'ok' } };
  for (const entries of [[toolResult, queued, removed], [queued, toolResult]]) {
    const { dir, t } = chatJustEnded(entries);
    runHook(dir, 'stop', stopFor(t), undefined, { ...QUICK, CLAUDE_NOTIFIER_CONFIRM_MS: '1500' });
    const l = logLines(dir)[0];
    assert.equal(l.queuedReport, undefined);
    assert.match(l.action, /^confirming: rings after 2 s quiet$/);
  }
});

test('a turn that ended on an API error is confirmed the same way; questions and permission ring at once', () => {
  const { dir, t } = chatJustEnded();
  runHook(dir, 'stop-failure', { session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: t, cwd: 'C:\\proj', hook_event_name: 'StopFailure', error: 'server_error' }, undefined, { ...QUICK, CLAUDE_NOTIFIER_CONFIRM_MS: '1500' });
  runHook(dir, 'permission', { session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: t, cwd: 'C:\\proj', tool_name: 'Bash' }, undefined, QUICK);
  runHook(dir, 'question', { session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: t, cwd: 'C:\\proj', tool_name: 'AskUserQuestion' }, undefined, QUICK);
  const [failure, permission, question] = logLines(dir);
  assert.match(failure.action, /^confirming: rings after 2 s quiet$/);
  assert.equal(permission.action, 'sent to extension');
  assert.equal(question.action, 'sent to extension');
  assert.deepEqual(events(dir).map((e) => e.kind), ['permission', 'question']);
});

test('without confirm.js (hooks copied by an older version) a finish rings at once', () => {
  const { dir, t } = chatJustEnded();
  fs.rmSync(path.join(dir, 'confirm.js'), { force: true });
  runHook(dir, 'stop', stopFor(t), undefined, QUICK);
  assert.equal(logLines(dir)[0].action, 'sent to extension (no confirm.js: rang at once)');
  assert.deepEqual(events(dir).map((e) => e.kind), ['finished']);
});
