'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const install = require('../src/install');

const HOOK_DIR = 'C:\\Users\\me\\.claude\\hooks\\claude-notifier';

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
  assert.deepEqual(Object.keys(next.hooks).sort(), ['PermissionRequest', 'PreToolUse', 'Stop']);
});

test('uninstall removes only notifier entries', () => {
  const next = install.withoutNotifierHooks(install.withNotifierHooks(realisticSettings(), HOOK_DIR));
  assert.equal(next.hooks.Stop, undefined);
  assert.equal(next.hooks.PermissionRequest, undefined);
  assert.equal(next.hooks.PreToolUse.length, 2);
  assert.equal(next.hooks.PostToolUse.length, 1);
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cn-install-'));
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
  assert.deepEqual(install.copyHookFiles(src, dir).sort(), [...install.HOOK_FILES].sort());
  assert.deepEqual(install.copyHookFiles(src, dir), []);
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
