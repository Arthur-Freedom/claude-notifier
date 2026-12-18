'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const install = require('../src/install');

const HOOK_DIR = 'C:\\Users\\me\\.claude\\hooks\\claude-notifier';
const ROOT = path.join(__dirname, '..');
const IS_WIN = process.platform === 'win32';

/** Shaped like the real ~/.claude/settings.json hooks section on this machine. */
function realisticSettings() {
  return {
    permissions: { allow: ['Bash(*)'], deny: [] },
    hooks: {
      PreToolUse: [
        { matcher: '.*screenshot.*', hooks: [{ type: 'command', command: 'bash "$HOME/.claude/hooks/resize-images.sh"', timeout: 30 }] },
        { matcher: 'Read', hooks: [{ type: 'command', command: 'bash "$HOME/.claude/hooks/pre-read-resize.sh"', timeout: 30 }] },
        { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\me\\.claude\\hooks\\claude-notifier-on-question.ps1"' }] },
      ],
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "C:/gitnexus-hook.cjs"', timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\me\\.claude\\hooks\\claude-notifier-on-stop.ps1"' }] }],
      PermissionRequest: [{ hooks: [{ type: 'command', command: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\me\\.claude\\hooks\\claude-notifier-on-permission.ps1"' }] }],
    },
    model: 'opus',
  };
}

test('old PowerShell entries are replaced in place by the Node hooks', () => {
  const next = install.withNotifierHooks(realisticSettings(), HOOK_DIR);
  assert.equal(next.hooks.Stop.length, 1);
  assert.equal(next.hooks.Stop[0].hooks[0].command, 'node "C:/Users/me/.claude/hooks/claude-notifier/on-stop.js"');
  assert.equal(next.hooks.PermissionRequest[0].hooks[0].command, 'node "C:/Users/me/.claude/hooks/claude-notifier/on-permission.js"');
  const pre = next.hooks.PreToolUse;
  assert.equal(pre.length, 3);
  assert.equal(pre[2].matcher, 'AskUserQuestion', 'keeps its slot');
  assert.equal(pre[2].hooks[0].command, 'node "C:/Users/me/.claude/hooks/claude-notifier/on-question.js"');
});

test('every other setting and hook is untouched', () => {
  const before = realisticSettings();
  const next = install.withNotifierHooks(before, HOOK_DIR);
  assert.deepEqual(next.permissions, before.permissions);
  assert.equal(next.model, 'opus');
  assert.deepEqual(next.hooks.PostToolUse, before.hooks.PostToolUse);
  assert.deepEqual(next.hooks.PreToolUse.slice(0, 2), before.hooks.PreToolUse.slice(0, 2));
  assert.deepEqual(before, realisticSettings(), 'input not mutated');
});

test('running it twice changes nothing the second time', () => {
  const once = install.withNotifierHooks(realisticSettings(), HOOK_DIR);
  assert.deepEqual(install.withNotifierHooks(once, HOOK_DIR), once);
});

test('works on settings with no hooks at all', () => {
  const next = install.withNotifierHooks({}, HOOK_DIR);
  assert.deepEqual(Object.keys(next.hooks).sort(), ['PermissionRequest', 'PreToolUse', 'Stop', 'StopFailure']);
});

test('a turn that ends on an API error is hooked too (StopFailure runs instead of Stop)', () => {
  const next = install.withNotifierHooks(realisticSettings(), HOOK_DIR);
  assert.equal(next.hooks.StopFailure.length, 1);
  assert.equal(next.hooks.StopFailure[0].hooks[0].command, 'node "C:/Users/me/.claude/hooks/claude-notifier/on-stop-failure.js"');
  assert.equal(next.hooks.StopFailure[0].matcher, undefined, 'every error type');
  assert.equal(install.withoutNotifierHooks(next).hooks.StopFailure, undefined, 'uninstall removes it');
});

test('uninstall removes only notifier entries', () => {
  const next = install.withoutNotifierHooks(install.withNotifierHooks(realisticSettings(), HOOK_DIR));
  assert.equal(next.hooks.Stop, undefined);
  assert.equal(next.hooks.PermissionRequest, undefined);
  assert.equal(next.hooks.PreToolUse.length, 2);
  assert.equal(next.hooks.PostToolUse.length, 1);
});

/** Temp folders made here; removed when the file is done. */
const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
function tempDir(prefix = 'cn-install-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

test('settings.json is written once, with a backup, and not again when already right', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.json');
  const original = JSON.stringify(realisticSettings(), null, 2);
  fs.writeFileSync(file, original);
  assert.equal(install.updateSettings(file, HOOK_DIR).changed, true);
  assert.equal(fs.readFileSync(`${file}.claude-notifier-backup`, 'utf8'), original);
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal(install.updateSettings(file, HOOK_DIR).changed, false);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop[0].hooks[0].command, 'node "C:/Users/me/.claude/hooks/claude-notifier/on-stop.js"');
});

test('a settings.json that is not valid JSON is never overwritten', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{ "hooks": { broken');
  const r = install.updateSettings(file, HOOK_DIR);
  assert.equal(r.changed, false);
  assert.match(r.error, /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "hooks": { broken');
});

test('a UTF-8 BOM in settings.json is tolerated', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '\uFEFF{"model":"opus"}');
  assert.equal(install.updateSettings(file, HOOK_DIR).changed, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).model, 'opus');
});

test('hook files are copied only when they differ', () => {
  const dir = tempDir();
  const src = path.join(__dirname, '..', 'hook');
  assert.deepEqual(install.copyHookFiles(src, dir).copied.sort(), [...install.HOOK_FILES].sort());
  assert.deepEqual(install.copyHookFiles(src, dir).copied, []);
});

test('the hook files installed are exactly these, confirm.js included (started by the Stop hook, not a settings.json hook)', () => {
  assert.deepEqual([...install.HOOK_FILES].sort(), ['confirm.js', 'core.js', 'on-permission.js', 'on-question.js', 'on-stop-failure.js', 'on-stop.js']);
  assert.ok(!install.HOOK_SPECS.some((s) => s.file === 'confirm.js'), 'confirm.js gets no settings.json entry');
});

test('every hook file the installer copies is in the bundle (a VSIX without one would install a broken hook)', () => {
  const bundled = path.join(__dirname, '..', 'hook');
  const absent = install.HOOK_FILES.filter((name) => !fs.existsSync(path.join(bundled, name)));
  assert.deepEqual(absent, []);
});

test('a hook file missing from the bundle is skipped and reported, and the rest are still copied', () => {
  const src = tempDir();
  const dest = tempDir();
  const present = install.HOOK_FILES.filter((n) => n !== 'confirm.js');
  for (const name of present) fs.writeFileSync(path.join(src, name), `// fake ${name}\n`);
  let r;
  assert.doesNotThrow(() => { r = install.copyHookFiles(src, dest); });
  assert.deepEqual(r.missing, ['confirm.js']);
  assert.deepEqual(r.copied.sort(), [...present].sort());
  assert.ok(!fs.existsSync(path.join(dest, 'confirm.js')));
});

test('legacy forwarders are written for the old hook paths', () => {
  const dir = tempDir();
  assert.equal(install.writeLegacyForwarders(dir, 'win32').length, 3);
  const ps1 = fs.readFileSync(path.join(dir, 'claude-notifier-on-stop.ps1'), 'utf8');
  assert.match(ps1, /claude-notifier\\on-stop\.js/);
  assert.deepEqual(install.writeLegacyForwarders(dir, 'win32'), []);
});

test('a user hook sharing an entry with ours survives (only our inner hook goes)', () => {
  const settings = { hooks: { Stop: [{ hooks: [
    { type: 'command', command: 'powershell -File "C:\\Users\\me\\.claude\\hooks\\claude-notifier-on-stop.ps1"' },
    { type: 'command', command: 'node "C:/my/own-stop-hook.js"' },
  ] }] } };
  const next = install.withNotifierHooks(settings, HOOK_DIR);
  const commands = next.hooks.Stop.flatMap((e) => e.hooks.map((h) => h.command));
  assert.ok(commands.includes('node "C:/my/own-stop-hook.js"'));
  assert.equal(commands.filter((c) => /claude-notifier/.test(c)).length, 1);
  const removed = install.withoutNotifierHooks(next);
  assert.deepEqual(removed.hooks.Stop.flatMap((e) => e.hooks.map((h) => h.command)), ['node "C:/my/own-stop-hook.js"']);
});

test('unrelated hooks that merely mention claude-notifier are left alone', () => {
  const dev = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "C:/work/claude-notifier/scripts/lint.js"' }] };
  const next = install.withNotifierHooks({ hooks: { PostToolUse: [dev] } }, HOOK_DIR);
  assert.deepEqual(next.hooks.PostToolUse, [dev]);
  assert.deepEqual(install.withoutNotifierHooks(next).hooks.PostToolUse, [dev]);
});

test('settings.json holding null or an array is refused, not overwritten', () => {
  const dir = tempDir();
  for (const content of ['null', '[]', '"text"']) {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, content);
    const r = install.updateSettings(file, HOOK_DIR);
    assert.equal(r.changed, false);
    assert.match(r.error, /JSON object/);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});

test('an edit by someone else during the update is kept, not overwritten', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ model: 'opus' }));
  let calls = 0;
  const r = install.updateSettings(file, HOOK_DIR, (s, hookDir) => {
    calls++;
    // Claude Code writes the file while we are computing our change.
    if (calls === 1) fs.writeFileSync(file, JSON.stringify({ model: 'opus', theme: 'dark' }));
    return install.withNotifierHooks(s, hookDir);
  });
  assert.equal(r.changed, true);
  assert.equal(calls, 2, 'redone from the new content');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.theme, 'dark');
  assert.ok(after.hooks.Stop);
});

// --- E2: hook files are never downgraded (audit 2026-12-18) -------------------

/** A fake hook bundle: every HOOK_FILES file, its content tagged with `tag`. */
function fakeBundle(tag) {
  const dir = tempDir();
  for (const name of install.HOOK_FILES) fs.writeFileSync(path.join(dir, name), `// CLAUDE-TEST-DELETE-ME ${name} ${tag}\n`);
  return dir;
}
const installedCore = (dir) => fs.readFileSync(path.join(dir, 'core.js'), 'utf8');

test('E2: the first copy stamps the hooks with the extension version; a missing stamp counts as older', () => {
  const dest = tempDir();
  fs.writeFileSync(path.join(dest, 'core.js'), '// unstamped, from 99.1.3 or earlier\n');
  const r = install.copyHookFiles(fakeBundle('A'), dest, '99.2.0');
  assert.ok(r.copied.includes('core.js'));
  assert.equal(fs.readFileSync(path.join(dest, install.VERSION_FILE), 'utf8').trim(), '99.2.0');
});

test('E2: an older bundle never replaces hooks a newer version installed, and says so', () => {
  const dest = tempDir();
  install.copyHookFiles(fakeBundle('new'), dest, '99.10.0');
  const r = install.copyHookFiles(fakeBundle('old'), dest, '99.9.0');
  assert.deepEqual(r.copied, []);
  assert.deepEqual(r.skipped.sort(), [...install.HOOK_FILES].sort(), 'reported, not silently dropped');
  assert.equal(r.installedVersion, '99.10.0');
  assert.match(installedCore(dest), /core\.js new/);
  assert.equal(fs.readFileSync(path.join(dest, install.VERSION_FILE), 'utf8').trim(), '99.10.0');
});

test('E2: a newer or equal bundle does replace them (numeric order, not text order)', () => {
  const dest = tempDir();
  install.copyHookFiles(fakeBundle('9'), dest, '99.9.0');
  const r = install.copyHookFiles(fakeBundle('10'), dest, '99.10.0');
  assert.deepEqual(r.skipped, []);
  assert.match(installedCore(dest), /core\.js 10/);
  assert.match(install.copyHookFiles(fakeBundle('10b'), dest, '99.10.0').copied.join(), /core\.js/, 'same version, changed file: copied');
  assert.equal(install.compareVersions('99.10.0', '99.9.0'), 1);
  assert.equal(install.compareVersions('99.2.0', '99.2.0'), 0);
  assert.equal(install.compareVersions('99.2.0', '100.0.0'), -1);
});

test('E2: installHooks reports hook files it left for a newer version', () => {
  const home = tempDir();
  const claude = path.join(home, '.claude');
  const o = { hookDir: path.join(claude, 'hooks', 'claude-notifier'), hooksRoot: path.join(claude, 'hooks'), settingsFile: path.join(claude, 'settings.json') };
  install.installHooks({ ...o, bundledHookDir: fakeBundle('new'), version: '99.3.0' });
  const r = install.installHooks({ ...o, bundledHookDir: fakeBundle('old'), version: '99.2.0' });
  assert.deepEqual(r.copied, []);
  assert.ok(r.skipped.includes('core.js'));
  assert.equal(r.installedVersion, '99.3.0');
  assert.equal(r.settings.error, undefined);
});

// --- U2: settings that are already right are not rewritten -------------------

test('U2: settings.json with correct notifier entries and an empty hook array of its own is not rewritten', () => {
  const file = path.join(tempDir(), 'settings.json');
  const right = install.withNotifierHooks({ model: 'opus' }, HOOK_DIR);
  fs.writeFileSync(file, JSON.stringify({ ...right, hooks: { ...right.hooks, Notification: [], SessionStart: [] } }, null, 2));
  const before = fs.readFileSync(file, 'utf8');
  const r = install.updateSettings(file, HOOK_DIR);
  assert.equal(r.changed, false, 'rewrote a settings.json whose notifier entries were already right');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('U2: an array the install or uninstall emptied is removed; one already empty stays', () => {
  const oldNotification = { hooks: [{ type: 'command', command: 'powershell -File "C:\\Users\\me\\.claude\\hooks\\claude-notifier-on-notification.ps1"' }] };
  const installed = install.withNotifierHooks({ hooks: { Notification: [oldNotification], SessionStart: [] } }, HOOK_DIR);
  assert.equal(installed.hooks.Notification, undefined, 'emptied by this install: removed');
  assert.deepEqual(installed.hooks.SessionStart, [], 'already empty: kept');
  const removed = install.withoutNotifierHooks(installed);
  assert.equal(removed.hooks.Stop, undefined);
  assert.deepEqual(removed.hooks, { SessionStart: [] });
  const untouched = { model: 'opus', hooks: { Notification: [] } };
  assert.deepEqual(install.withoutNotifierHooks(untouched), untouched, 'nothing of ours: nothing changes');
  assert.deepEqual(install.withoutNotifierHooks({ hooks: {} }), { hooks: {} });
  assert.deepEqual(install.withoutNotifierHooks({ hooks: { Stop: installed.hooks.Stop } }), {}, 'hooks emptied by uninstall: removed');
});

// --- U1: uninstall never leaves settings.json pointing at deleted files ------

/** A fake home with the hooks installed from this repo's bundle. */
function installedHome() {
  const home = tempDir('cn-uhome-');
  const claude = path.join(home, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  const settingsFile = path.join(claude, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ model: 'opus' }, null, 2));
  const hookDir = path.join(claude, 'hooks', 'claude-notifier');
  const r = install.installHooks({ bundledHookDir: path.join(ROOT, 'hook'), hookDir, hooksRoot: path.join(claude, 'hooks'), settingsFile });
  assert.equal(r.settings.changed, true);
  return { home, settingsFile, hookDir, stopHook: path.join(hookDir, 'on-stop.js') };
}
const runUninstall = (home) => spawnSync(process.execPath, [path.join(ROOT, 'src', 'uninstall.js')], { env: { ...process.env, USERPROFILE: home, HOME: home }, encoding: 'utf8', timeout: 60000 });

async function waitFor(fn, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting');
}

test('U1: uninstall removes the entries and then the files', () => {
  const { home, settingsFile, hookDir } = installedHome();
  const r = runUninstall(home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { model: 'opus' });
  assert.ok(!fs.existsSync(hookDir));
});

test('U1: when settings.json cannot be parsed, uninstall keeps the hook files and says why', () => {
  const { home, settingsFile, stopHook } = installedHome();
  const broken = fs.readFileSync(settingsFile, 'utf8').replace(/}\s*$/, ',');
  fs.writeFileSync(settingsFile, broken);
  const r = runUninstall(home);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /could not take the notifier hooks out of .*settings\.json.*not valid JSON/);
  assert.ok(fs.existsSync(stopHook), 'the hook settings.json may still run is still there');
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), broken, 'and the file is untouched');
});

test('U1: when another program holds settings.json open, uninstall keeps the hook files; a later run finishes the job', { skip: !IS_WIN && 'Windows file-sharing semantics' }, async () => {
  const { home, settingsFile, stopHook, hookDir } = installedHome();
  const ready = path.join(home, 'locked');
  const q = (s) => s.replace(/'/g, "''");
  // Opened for reading, shared for reading only: Windows then refuses to
  // replace the file, as with an editor, a backup tool or a virus scan.
  const holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$f=[System.IO.File]::Open('${q(settingsFile)}','Open','Read','Read'); New-Item -ItemType File '${q(ready)}' | Out-Null; Start-Sleep -Seconds 8; $f.Close()`], { windowsHide: true });
  const gone = new Promise((res) => holder.on('exit', res));
  let r;
  try {
    await waitFor(() => fs.existsSync(ready));
    r = runUninstall(home);
  } finally {
    holder.kill();
  }
  await gone;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /could not take the notifier hooks out of/);
  const stillRegistered = fs.readFileSync(settingsFile, 'utf8').includes('claude-notifier/on-stop.js');
  assert.ok(stillRegistered, 'the lock really kept settings.json from changing');
  if (!fs.existsSync(stopHook)) {
    const asClaudeCodeRunsIt = spawnSync(process.execPath, [stopHook], { input: '{}', encoding: 'utf8' });
    assert.fail(`settings.json still runs on-stop.js, which uninstall deleted; Claude Code gets exit ${asClaudeCodeRunsIt.status}: ${String(asClaudeCodeRunsIt.stderr).split('\n').find((l) => /Cannot find module|Error/.test(l))}`);
  }
  // Lock released: the next uninstall run completes.
  const again = runUninstall(home);
  assert.equal(again.stderr, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { model: 'opus' });
  assert.ok(!fs.existsSync(hookDir));
});
