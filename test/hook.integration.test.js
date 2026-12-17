'use strict';
// Runs the real hook scripts as separate processes, the way Claude Code does:
// JSON on stdin, effects on disk. CLAUDE_NOTIFIER_DRY_RUN keeps the terminal
// fallback from playing sounds or showing balloons during tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const install = require('../src/install');

const FIX = path.join(__dirname, 'fixtures');
const realStops = JSON.parse(fs.readFileSync(path.join(FIX, 'probe-stop-payloads.json'), 'utf8'))
  .map((p) => ({ ...p, transcript_path: path.join(FIX, 'probe-transcript.jsonl') }));
const [PAUSED_FOR_AGENT, PAUSED_FOR_SHELL, ALL_DONE] = realStops;
const IS_WIN = process.platform === 'win32';

/** A fresh ~/.claude/hooks lookalike with the hooks installed into it. */
function hooksRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-hooks-'));
  const dir = path.join(root, 'claude-notifier');
  install.copyHookFiles(path.join(__dirname, '..', 'hook'), dir);
  return { root, dir };
}

function runHook(dir, name, payload, input, extraEnv = {}) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(dir, `on-${name}.js`)], {
    input: input ?? JSON.stringify(payload),
    env: { ...process.env, CLAUDE_NOTIFIER_DRY_RUN: '1', ...extraEnv },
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

// The stand-in "old VS Code window" is this test's own node process.
const AS_VSCODE = { CLAUDE_NOTIFIER_VSCODE_IMAGE: path.basename(process.execPath) };

test('old extension window still running: it is only told about real finishes', () => {
  const { root, dir } = hooksRoot();
  legacyMarker(root);
  const signal = path.join(root, 'claude-signal');
  runHook(dir, 'stop', PAUSED_FOR_AGENT, undefined, AS_VSCODE);
  runHook(dir, 'stop', PAUSED_FOR_SHELL, undefined, AS_VSCODE);
  assert.equal(fs.existsSync(signal), false, 'no "done" while background work runs');
  runHook(dir, 'stop', ALL_DONE, undefined, AS_VSCODE);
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
