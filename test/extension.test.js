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
const ROOT = path.join(__dirname, '..');
const IS_WIN = process.platform === 'win32';
const realStops = JSON.parse(fs.readFileSync(path.join(FIX, 'probe-stop-payloads.json'), 'utf8'))
  .map((p) => ({ ...p, transcript_path: path.join(FIX, 'probe-transcript.jsonl') }));

/** Temp folders and stand-in processes made here; removed when the file is done. */
const temps = [];
const children = [];
test.after(() => {
  for (const c of children) { try { c.kill(); } catch { /* already gone */ } }
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fakeHome() {
  const home = tempDir('cn-home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] } }, null, 2));
  return home;
}

// CLAUDE_NOTIFIER_CONFIRM_MS=0: the Stop hook rings a finish at once instead of
// waiting 15 s for the chat to stay quiet (that wait is tested in
// hook.integration.test.js; here it would only outlast the windows).
const envFor = (home, extra = {}) => ({ ...process.env, USERPROFILE: home, HOME: home, CLAUDE_NOTIFIER_DRY_RUN: '1', CLAUDE_NOTIFIER_CONFIRM_MS: '0', ...extra });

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
  // The same call Claude Code makes for its own session list: without the
  // options it would switch the user's preferred chat location to the panel.
  // (The harness reports calls as JSON, so the unused arguments read null.)
  assert.deepEqual(open.map((c) => c.args), [['claude-vscode.editor.open', realStops[2].session_id, null, null, null, null, { programmatic: 'honor-preferred-location' }]]);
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

// ---------------------------------------------------------------------------
// Which window shows an event, and only once (audit 2026-12-18: E1, C1, D5).
// Events are dropped straight into events/ the way hook/core.js writeEvent
// does (temp file + rename), so these tests do not depend on the Stop hook's
// own timing. All names and folders are fake.
// ---------------------------------------------------------------------------

const hookDir = (home) => path.join(home, '.claude', 'hooks', 'claude-notifier');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const infos = (calls) => calls.filter((c) => c.kind === 'info');
const logText = (calls) => calls.filter((c) => c.kind === 'log').map((c) => c.args[0]).join('\n');
const readyCount = (home) => { try { return fs.readdirSync(path.join(home, 'harness-ready')).length; } catch { return 0; } };
const eventFiles = (home) => { try { return fs.readdirSync(path.join(hookDir(home), 'events')); } catch { return []; } };

function dropEvent(home, extra = {}) {
  const dir = path.join(hookDir(home), 'events');
  fs.mkdirSync(dir, { recursive: true });
  const event = { v: 1, ts: Date.now(), kind: 'finished', sessionId: 'CLAUDE-TEST-DELETE-ME-0001', cwd: 'C:\\fake\\a', title: 'CLAUDE-TEST-DELETE-ME chat', reason: 'test', ...extra };
  const base = `${Date.now()}-test-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(path.join(dir, `${base}.tmp`), JSON.stringify(event));
  fs.renameSync(path.join(dir, `${base}.tmp`), path.join(dir, `${base}.json`));
  return event;
}

/**
 * A window that is alive (its process runs, its marker is fresh) but never
 * drains events: what a hung extension host looks like to the other windows.
 * close() is what a reload or close does: the marker goes, the process ends.
 */
function silentWindow(home, folders) {
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  children.push(proc);
  const marker = path.join(hookDir(home), 'active.d', String(proc.pid));
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ pid: proc.pid, folders, updatedAt: new Date().toISOString() }));
  return { pid: proc.pid, close() { try { fs.unlinkSync(marker); } catch { /* gone */ } proc.kill(); } };
}

/** The ISO time the extension logged a line matching re (output lines start "[<ISO>] "). */
function loggedAt(calls, re) {
  const line = calls.filter((c) => c.kind === 'log').map((c) => c.args[0]).find((l) => re.test(l));
  return line ? Date.parse(line.slice(1, line.indexOf(']'))) : NaN;
}

test('E1: an event whose owner window closes before taking it is shown by a window still running', async () => {
  const home = fakeHome();
  const b = startWindow(home, 'C:\\fake\\b', 6500, '0');
  await waitFor(() => markers(home).length === 1);
  const a = silentWindow(home, ['C:\\fake\\a']);
  dropEvent(home, { cwd: 'C:\\fake\\a' });
  await sleep(2500); // B has drained at least twice: A owns the event, so B left it
  a.close(); // A reloads before taking it (its deactivate removes its marker)
  const calls = await b;
  assert.equal(infos(calls).length, 1, `no window showed it; event files left: ${eventFiles(home).join(', ')}`);
  assert.doesNotMatch(logText(calls), /has not taken/, 'taken because A is gone, well before the 10 s hung-owner wait');
  assert.deepEqual(eventFiles(home), [], 'claimed and removed');
});

test('D5: an event whose owner window is hung is shown by another window after about 10 s, not before', async () => {
  const home = fakeHome();
  const b = startWindow(home, 'C:\\fake\\b', 14000, '0');
  await waitFor(() => markers(home).length === 1);
  const a = silentWindow(home, ['C:\\fake\\a']);
  const event = dropEvent(home, { cwd: 'C:\\fake\\a' });
  const calls = await b;
  a.close();
  assert.equal(infos(calls).length, 1, `no window showed it; event files left: ${eventFiles(home).join(', ')}`);
  assert.match(logText(calls), new RegExp(`window ${a.pid} has not taken finished for "CLAUDE-TEST-DELETE-ME chat" in \\d+ s; showing it here`));
  const shownAfter = loggedAt(calls, /\] finished: "CLAUDE-TEST-DELETE-ME chat"/) - event.ts;
  assert.ok(shownAfter >= 9500, `shown ${shownAfter} ms after the event: the owner got no time to take it`);
});

test('a hung owner that wakes up after another window took its event does not show it again', async () => {
  const home = fakeHome();
  const grace = { CLAUDE_NOTIFIER_OWNER_GRACE_MS: '2000' };
  // A owns the chat's folder; right after reading the event its extension
  // host is busy for 8 s. B takes the event after the (shortened) 2 s wait.
  const a = startWindow(home, 'C:\\fake\\a', 12000, '0', { ...grace, CN_TEST_EVENT_READ_PAUSE_MS: '8000' });
  const b = startWindow(home, 'C:\\fake\\b', 12000, '0', grace);
  await waitFor(() => markers(home).length === 2);
  dropEvent(home, { cwd: 'C:\\fake\\a' });
  const [ca, cb] = await Promise.all([a, b]);
  assert.ok(ca.some((c) => c.kind === 'paused'), 'A read the event before it hung');
  assert.deepEqual([infos(ca).length, infos(cb).length], [0, 1], 'shown once, by B');
  assert.deepEqual(eventFiles(home), []);
});

test('two windows that both pick themselves for one event, at the same instant, show it once', async () => {
  const home = fakeHome();
  // Windows can disagree on the owner (a marker mid-rewrite reads as no
  // folders; after sleep every marker is stale). Here no window can write its
  // marker, so each sees no live window and picks itself. Each reads the event,
  // then is busy 2 s: both have read it before either acts.
  fs.mkdirSync(hookDir(home), { recursive: true });
  fs.writeFileSync(path.join(hookDir(home), 'active.d'), 'CLAUDE-TEST-DELETE-ME: a file, so no marker can be written');
  const slow = { CN_TEST_EVENT_READ_PAUSE_MS: '2000' };
  const x = startWindow(home, 'C:\\fake\\x', 7000, '0', slow);
  const y = startWindow(home, 'C:\\fake\\y', 7000, '0', slow);
  await waitFor(() => readyCount(home) === 2);
  await sleep(300);
  dropEvent(home, { cwd: 'C:\\fake\\x' });
  const [cx, cy] = await Promise.all([x, y]);
  assert.deepEqual([cx, cy].map((c) => c.filter((k) => k.kind === 'paused').length), [1, 1], 'both windows read the event before either took it');
  assert.equal(infos(cx).length + infos(cy).length, 1, `shown by ${infos(cx).length} + ${infos(cy).length} windows`);
  assert.deepEqual(eventFiles(home), [], 'no claimed file left behind');
});

test('C1: the window the chat was launched in shows it, even after Bash cd moved it into another window\'s folder; Open chat keeps the preferred location', async () => {
  const home = fakeHome();
  const a = startWindow(home, 'C:\\fake\\a', 4000, '1');
  const b = startWindow(home, 'C:\\fake\\b', 4000, '1');
  await waitFor(() => markers(home).length === 2);
  const event = dropEvent(home, { cwd: 'C:\\fake\\a\\sub', launchCwd: 'C:\\fake\\b' });
  const [ca, cb] = await Promise.all([a, b]);
  assert.deepEqual([infos(ca).length, infos(cb).length], [0, 1], 'B, where the chat runs');
  const opens = cb.filter((c) => c.kind === 'executeCommand' && c.args[0] === 'claude-vscode.editor.open').map((c) => c.args);
  // Claude Code's own call from its session list; a bare id would rewrite the
  // user's claudeCode.preferredLocation to "panel" (audit 2026-12-18 D8: Claude
  // Code's function executed; the stand-in here only records the arguments).
  assert.deepEqual(opens, [['claude-vscode.editor.open', event.sessionId, null, null, null, null, { programmatic: 'honor-preferred-location' }]]);
});

// ---------------------------------------------------------------------------
// P2: chat titles are free text and PowerShell ends '...' at ‘ ’ ‚ ‛ too.
// ---------------------------------------------------------------------------

/** Parse (never run) a script with PowerShell's own parser: its errors and command names. */
function psParse(script) {
  const file = path.join(tempDir('cn-psparse-'), 'script.ps1');
  fs.writeFileSync(file, `\uFEFF${script}`, 'utf8');
  const probe = `$t=$null;$e=$null;$a=[System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}',[ref]$t,[ref]$e);` +
    '$c=$a.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst]},$true)|ForEach-Object{$_.GetCommandName()};' +
    '@{errors=@($e|ForEach-Object{$_.Message});commands=@($c)}|ConvertTo-Json -Compress';
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', probe], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  return JSON.parse(r.stdout.trim());
}

test('P2: no chat title text reaches PowerShell source; sound and balloon scripts parse cleanly', { skip: !IS_WIN && 'PowerShell is Windows only' }, async () => {
  const core = require('../hook/core');
  const home = fakeHome();
  const title = 'CLAUDE-TEST-DELETE-ME the user\u2019s app \u2019; Remove-Item -Recurse CLAUDE-TEST-DELETE-ME; \u2019 $(Get-Date)';
  // Not a dry run: the window builds the real scripts. child_process is a
  // recorder in this window, so nothing is started and nothing is heard.
  const win = startWindow(home, 'C:\\fake\\a', 3000, '0', { CLAUDE_NOTIFIER_DRY_RUN: '0', CN_TEST_STUB_CHILD_PROCESS: '1' });
  await waitFor(() => markers(home).length === 1);
  dropEvent(home, { cwd: 'C:\\fake\\a', title });
  const calls = await win;
  assert.equal(infos(calls).length, 1);
  const scripts = calls.filter((c) => c.kind === 'exec' && /^powershell /.test(c.args[0]))
    .map((c) => Buffer.from(c.args[0].match(/-EncodedCommand (\S+)/)[1], 'base64').toString('utf16le'));
  assert.equal(scripts.length, 2, 'one for the sound, one for the balloon');
  for (const s of scripts) {
    for (const raw of [title, '\u2019', 'Remove-Item', '$(Get-Date)']) assert.ok(!s.includes(raw), `raw title text ${JSON.stringify(raw)} in: ${s}`);
  }
  assert.ok(scripts.some((s) => s.includes(core.psLiteral(title))), 'the title travels as base64');
  for (const s of scripts) {
    const parsed = psParse(s);
    assert.deepEqual(parsed.errors, [], s);
    assert.ok(!parsed.commands.includes('Remove-Item'), `the title became a command: ${JSON.stringify(parsed.commands)}`);
  }
});

// ---------------------------------------------------------------------------
// E2: windows on different extension versions (normal after an update until
// every window is reloaded) must not put their own hooks back in turn.
// ---------------------------------------------------------------------------

/** A copy of this extension (hook, src, package.json) with the given version; a fixed snapshot. */
function bundleCopy(version, coreSuffix = '') {
  const dir = tempDir('cn-bundle-');
  for (const d of ['hook', 'src']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2));
  if (coreSuffix) fs.appendFileSync(path.join(dir, 'hook', 'core.js'), coreSuffix);
  return dir;
}

test('E2: a window on an older version never puts its older hooks back over a newer install', async () => {
  const home = fakeHome();
  const newer = bundleCopy('99.10.0');
  const older = bundleCopy('99.9.0', '\n// CLAUDE-TEST-DELETE-ME older bundle\n');
  const fast = { CLAUDE_NOTIFIER_HEARTBEAT_MS: '300' };
  const [, olderCalls] = await Promise.all([
    startWindow(home, 'C:\\fake\\new', 3500, '0', { ...fast, CN_EXT_ROOT: newer }),
    startWindow(home, 'C:\\fake\\old', 3500, '0', { ...fast, CN_EXT_ROOT: older }),
  ]);
  const installed = fs.readFileSync(path.join(hookDir(home), 'core.js'), 'utf8');
  assert.equal(installed, fs.readFileSync(path.join(newer, 'hook', 'core.js'), 'utf8'), 'the newer core.js is what stays installed');
  assert.equal(fs.readFileSync(path.join(hookDir(home), 'version'), 'utf8').trim(), '99.10.0', 'numeric order: 99.10 is newer than 99.9');
  // No restore at all leaves no log line, and then no log file.
  const logFile = path.join(hookDir(home), 'notifier.log');
  const audit = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const rewrites = audit.filter((l) => l.source === 'extension' && /copied \[[^\]]*core\.js/.test(String(l.action)));
  assert.ok(rewrites.length <= 1, `core.js rewritten ${rewrites.length} times in 3.5 s by ${new Set(rewrites.map((l) => l.window)).size} windows (heartbeat 300 ms; 60 s in real use)`);
  assert.match(logText(olderCalls), /hooks: not copied \[core\.js\]: version 99\.10\.0 is installed and this window runs 99\.9\.0/);
});
