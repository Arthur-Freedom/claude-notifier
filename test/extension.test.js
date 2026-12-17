'use strict';
// End to end, without a real VS Code window: real hook process -> event file ->
// extension (in a recording vscode stand-in) -> notification and "Open chat".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const FIX = path.join(__dirname, 'fixtures');
const HARNESS = path.join(__dirname, 'extension.harness.js');
const realStops = JSON.parse(fs.readFileSync(path.join(FIX, 'probe-stop-payloads.json'), 'utf8'))
  .map((p) => ({ ...p, transcript_path: path.join(FIX, 'probe-transcript.jsonl') }));

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-home-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] } }, null, 2));
  return home;
}

const envFor = (home, extra = {}) => ({ ...process.env, USERPROFILE: home, HOME: home, CLAUDE_NOTIFIER_DRY_RUN: '1', ...extra });

/** Start one "window". Resolves with its recorded calls when it exits. */
function startWindow(home, folder, runMs, click = '1', extraEnv = {}) {
  const child = spawn(process.execPath, [HARNESS, folder, String(runMs), click], { env: envFor(home, extraEnv) });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  return new Promise((resolve, reject) => {
    child.on('exit', () => {
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`harness output not JSON: ${out}\n${err}`)); }
    });
  });
}

function runStopHook(home, payload) {
  const hook = path.join(home, '.claude', 'hooks', 'claude-notifier', 'on-stop.js');
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env: envFor(home), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

async function waitFor(fn, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting');
}

const markers = (home) => {
  try { return fs.readdirSync(path.join(home, '.claude', 'hooks', 'claude-notifier', 'active.d')); } catch { return []; }
};

test('real Stop sequence through the extension: one "finished", named, Open chat opens that chat', async () => {
  const home = fakeHome();
  const folder = realStops[0].cwd;
  const win = startWindow(home, folder, 5000);
  await waitFor(() => markers(home).length === 1);
  for (const p of realStops) runStopHook(home, p);
  const calls = await win;

  assert.ok(calls.some((c) => c.kind === 'activated'), JSON.stringify(calls.filter((c) => c.kind === 'activateThrew')));
  const infos = calls.filter((c) => c.kind === 'info');
  assert.deepEqual(infos.map((c) => c.args[0]), ['Claude finished: Background sleep and agent probe']);
  assert.deepEqual(infos[0].args[1], ['Open chat']);
  const open = calls.filter((c) => c.kind === 'executeCommand');
  assert.deepEqual(open.map((c) => c.args), [['claude-vscode.editor.open', realStops[2].session_id]]);
  const logs = calls.filter((c) => c.kind === 'log').map((c) => c.args[0]).join('\n');
  assert.match(logs, /dry run: would play .*tada\.wav/i, 'Hero falls back to tada on Windows, as before');
  assert.match(logs, /would show balloon "Claude finished" \/ "Background sleep and agent probe"/);
  assert.equal(calls.filter((c) => c.kind === 'warning').length, 0, JSON.stringify(calls.filter((c) => c.kind === 'warning')));
  const audit = fs.readFileSync(path.join(home, '.claude', 'hooks', 'claude-notifier', 'notifier.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const shown = audit.filter((l) => l.source === 'extension');
  assert.deepEqual(shown.map((l) => [l.kind, l.action]), [['finished', 'shown (sound+popup)']], 'one log shows hook verdicts and what was shown');
  assert.deepEqual(audit.filter((l) => l.hook === 'stop').map((l) => l.kind), ['working', 'working', 'finished']);
});

test('activation registers the hooks in settings.json and keeps them after the window closes', async () => {
  const home = fakeHome();
  await startWindow(home, 'C:\\proj', 300);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.match(settings.hooks.Stop[0].hooks[0].command, /^node ".*\/\.claude\/hooks\/claude-notifier\/on-stop\.js"$/);
  assert.equal(settings.hooks.PostToolUse[0].hooks[0].command, 'node other.js', 'other hooks untouched');
  assert.equal(settings.model, 'opus');
  assert.deepEqual(markers(home), [], 'marker removed on deactivate');
});

test('status bar counts chats still working on background work', async () => {
  const home = fakeHome();
  const win = startWindow(home, realStops[0].cwd, 2500);
  await waitFor(() => markers(home).length === 1);
  runStopHook(home, realStops[0]);
  const calls = await win;
  const bar = calls.find((c) => c.kind === 'statusBar').args[0];
  assert.equal(bar, '$(unmute) Claude · 1 working');
  assert.equal(calls.filter((c) => c.kind === 'info').length, 0, 'no notification while working');
});

test('two windows: only the one whose workspace holds the chat speaks', async () => {
  const home = fakeHome();
  const chatFolder = realStops[2].cwd;
  const owner = startWindow(home, chatFolder, 5000);
  const other = startWindow(home, 'C:\\some\\other\\project', 5000);
  await waitFor(() => markers(home).length === 2);
  runStopHook(home, realStops[2]);
  const [ownerCalls, otherCalls] = await Promise.all([owner, other]);
  assert.equal(ownerCalls.filter((c) => c.kind === 'info').length, 1);
  assert.equal(otherCalls.filter((c) => c.kind === 'info').length, 0);
});

test('heartbeat puts the hooks back after something removed them (old version shutting down)', async () => {
  const home = fakeHome();
  const settingsFile = path.join(home, '.claude', 'settings.json');
  const forwarder = path.join(home, '.claude', 'hooks', 'claude-notifier-on-stop.ps1');
  const win = startWindow(home, 'C:\\proj', 2500, '1', { CLAUDE_NOTIFIER_HEARTBEAT_MS: '300' });
  await waitFor(() => markers(home).length === 1 && fs.existsSync(forwarder));
  // What the old extension's shutdown does: strip our entries, delete its hook files.
  fs.writeFileSync(settingsFile, JSON.stringify({ model: 'opus' }, null, 2));
  fs.unlinkSync(forwarder);
  await win;
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.ok(settings.hooks?.Stop?.[0]?.hooks?.[0]?.command?.endsWith('/claude-notifier/on-stop.js"'), JSON.stringify(settings));
  assert.equal(settings.model, 'opus');
  assert.ok(fs.existsSync(forwarder), 'forwarder restored');
  const log = fs.readFileSync(path.join(home, '.claude', 'hooks', 'claude-notifier', 'notifier.log'), 'utf8');
  assert.match(log, /restored hooks/);
});
