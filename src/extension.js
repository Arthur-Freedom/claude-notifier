// @ts-check
'use strict';
/**
 * Claude Notifier — VS Code side.
 *
 * Hooks (hook/*.js, run by Claude Code) decide what happened and drop one JSON
 * event per hook call into ~/.claude/hooks/claude-notifier/events/. Every
 * window running this extension sees the events; exactly one (the one whose
 * workspace holds the chat, see router.chooseOwner) shows each of them.
 */

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec, execFile } = require('child_process');
const { SessionRouter, chooseOwner, describe } = require('./router');
const install = require('./install');

const IS_WIN = process.platform === 'win32';
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const HOOKS_ROOT = path.join(CLAUDE_DIR, 'hooks');
const HOOK_DIR = path.join(HOOKS_ROOT, 'claude-notifier');
const SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');
const OWN_MARKER = path.join(HOOK_DIR, 'active.d', String(process.pid));

const HEARTBEAT_MS = 60 * 1000;
const POLL_MS = 1500;
/** Events older than this are dropped unshown: a late "finished" only confuses. */
const EVENT_STALE_MS = 2 * 60 * 1000;
/** Event files nobody claimed are deleted after this. */
const EVENT_MAX_AGE_MS = 10 * 60 * 1000;
const OPEN_CHAT = 'Open chat';
/** Tests set this so nothing audible or visible leaves the process. */
const DRY_RUN = process.env.CLAUDE_NOTIFIER_DRY_RUN === '1';

/** Settings key and default sound per event kind (same as the original extension). */
const KIND_SETTINGS = {
  finished: { key: 'taskCompleted', defaultSound: 'Hero' },
  question: { key: 'asksQuestion', defaultSound: 'Funk' },
  permission: { key: 'needsPermission', defaultSound: 'Glass' },
};

/** @type {any} hook/core.js, loaded from this extension's own bundle */
let core;
/** @type {SessionRouter} */
let router;
/** @type {vscode.StatusBarItem} */
let statusBar;
/** @type {vscode.OutputChannel} */
let output;
/** @type {fs.FSWatcher | null} */
let watcher = null;
/** @type {NodeJS.Timeout[]} */
const intervals = [];
/** Event files this window has already looked at. */
const seen = new Set();
let draining = false;
let drainAgain = false;

/** @param {string} msg */
function log(msg) {
  output?.appendLine(`[${new Date().toISOString()}] ${msg}`);
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  output = vscode.window.createOutputChannel('Claude Notifier');
  context.subscriptions.push(output);
  core = require(path.join(context.extensionPath, 'hook', 'core.js'));

  setUpHooks(context);
  syncConfig();
  writeMarker();
  checkNode();

  router = new SessionRouter({
    notify: showNotification,
    onChange: updateStatusBar,
    debounceMs: () => vscode.workspace.getConfiguration('claudeNotifier').get('doneDebounceMs', 2000),
  });

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'claudeNotifier.toggleSound';
  statusBar.show();
  context.subscriptions.push(statusBar);
  updateStatusBar();

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeNotifier.toggleSound', toggleSound),
    vscode.commands.registerCommand('claudeNotifier.showLog', showLog),
    vscode.commands.registerCommand('claudeNotifier.testNotification', testNotification),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeNotifier')) syncConfig();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => writeMarker()),
  );

  startWatching();
  intervals.push(setInterval(writeMarker, HEARTBEAT_MS));
  intervals.push(setInterval(() => updateStatusBar(), HEARTBEAT_MS));
}

/** @param {vscode.ExtensionContext} context */
function setUpHooks(context) {
  try {
    const r = install.installHooks({
      bundledHookDir: path.join(context.extensionPath, 'hook'),
      hookDir: HOOK_DIR,
      hooksRoot: HOOKS_ROOT,
      settingsFile: SETTINGS_FILE,
    });
    log(`hooks: copied [${r.copied.join(', ')}], forwarders [${r.forwarders.join(', ')}], settings.json ${r.settings.changed ? 'updated' : 'already right'}`);
    if (r.settings.error) {
      log(`settings.json: ${r.settings.error}`);
      vscode.window.showWarningMessage(`Claude Notifier could not register its hooks: ${r.settings.error}`);
    }
    if (!core.legacyExtensionAlive(core.pathsFor(HOOK_DIR))) {
      const removed = install.removeLegacyLeftovers(HOOKS_ROOT);
      if (removed.length) log(`removed old leftovers: ${removed.join(', ')}`);
    }
  } catch (e) {
    log(`hook setup failed: ${/** @type {any} */ (e)?.stack ?? e}`);
    vscode.window.showWarningMessage(`Claude Notifier could not set up its hooks: ${e}`);
  }
}

function checkNode() {
  execFile('node', ['--version'], { timeout: 5000, windowsHide: true }, (err) => {
    if (!err) return;
    log(`node not found on PATH: ${err.message}`);
    vscode.window.showWarningMessage('Claude Notifier runs its Claude Code hooks with Node.js, but "node" was not found on PATH. Install Node.js, then restart Claude Code.');
  });
}

function writeMarker() {
  try {
    fs.mkdirSync(path.dirname(OWN_MARKER), { recursive: true });
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    install.writeAtomic(OWN_MARKER, JSON.stringify({ pid: process.pid, folders, updatedAt: new Date().toISOString() }));
  } catch (e) {
    log(`could not write window marker: ${e}`);
  }
}

function syncConfig() {
  const cfg = vscode.workspace.getConfiguration('claudeNotifier');
  const config = {};
  for (const { key, defaultSound } of Object.values(KIND_SETTINGS)) {
    config[key] = { level: cfg.get(`${key}.level`, 'sound+popup'), sound: cfg.get(`${key}.sound`, defaultSound) };
  }
  try {
    fs.mkdirSync(HOOK_DIR, { recursive: true });
    install.writeAtomic(path.join(HOOK_DIR, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  } catch (e) {
    log(`could not write config: ${e}`);
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function startWatching() {
  const dir = path.join(HOOK_DIR, 'events');
  fs.mkdirSync(dir, { recursive: true });
  try {
    watcher = fs.watch(dir, () => drain());
    watcher.on('error', (e) => log(`watcher error: ${e}`));
  } catch (e) {
    log(`fs.watch unavailable, polling only: ${e}`);
  }
  // fs.watch can miss events on Windows; the poll is the safety net.
  intervals.push(setInterval(() => drain(), POLL_MS));
  drain();
}

function drain() {
  if (draining) { drainAgain = true; return; }
  draining = true;
  try {
    do {
      drainAgain = false;
      drainOnce();
    } while (drainAgain);
  } catch (e) {
    log(`drain failed: ${/** @type {any} */ (e)?.stack ?? e}`);
  } finally {
    draining = false;
  }
}

function drainOnce() {
  const dir = path.join(HOOK_DIR, 'events');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const present = new Set(names);
  for (const name of seen) if (!present.has(name)) seen.delete(name);
  const now = Date.now();
  const instances = core.liveExtensionMarkers(core.pathsFor(HOOK_DIR), now);
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    if (!name.endsWith('.json')) {
      removeIfOlderThan(file, EVENT_MAX_AGE_MS, now);
      continue;
    }
    if (seen.has(name)) {
      removeIfOlderThan(file, EVENT_MAX_AGE_MS, now);
      continue;
    }
    seen.add(name);
    let event;
    try {
      event = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      log(`unreadable event ${name}: ${e}`);
      continue;
    }
    const owner = chooseOwner(event.cwd ?? '', instances);
    if (owner !== null && owner !== process.pid) continue;
    tryUnlink(file);
    if (now - Number(event.ts) > EVENT_STALE_MS) {
      log(`dropped stale ${event.kind} for "${event.title}" (${Math.round((now - event.ts) / 1000)} s old)`);
      continue;
    }
    log(`${event.kind}: "${event.title}" (${event.reason ?? ''})`);
    router.handle(event);
  }
}

/** @param {string} file @param {number} maxAge @param {number} now */
function removeIfOlderThan(file, maxAge, now) {
  try {
    if (now - fs.statSync(file).mtimeMs > maxAge) fs.unlinkSync(file);
  } catch { /* gone */ }
}

/** @param {string} file */
function tryUnlink(file) {
  try { fs.unlinkSync(file); } catch { /* another window took it */ }
}

// ---------------------------------------------------------------------------
// Showing a notification
// ---------------------------------------------------------------------------

function isMuted() {
  return fs.existsSync(path.join(HOOK_DIR, 'muted')) || fs.existsSync(path.join(HOOKS_ROOT, 'claude-notifier-muted'));
}

/** @param {import('./router').NotifierEvent} event */
function showNotification(event) {
  const kind = /** @type {'finished'|'question'|'permission'} */ (event.kind);
  const spec = KIND_SETTINGS[kind];
  if (!spec) return;
  if (isMuted()) {
    log(`muted: ${event.kind} for "${event.title}"`);
    return;
  }
  const cfg = vscode.workspace.getConfiguration('claudeNotifier');
  const level = cfg.get(`${spec.key}.level`, 'sound+popup');
  const { heading, body, message } = describe(event);
  const isRemote = !!vscode.env.remoteName;
  if (level === 'sound+popup' || level === 'sound') {
    if (isRemote) playRemoteBell();
    else playLocalSound(cfg.get(`${spec.key}.sound`, spec.defaultSound), kind);
  }
  if (level === 'sound+popup' || level === 'popup') {
    const actions = event.sessionId ? [OPEN_CHAT] : [];
    vscode.window.showInformationMessage(message, ...actions).then((choice) => {
      if (choice === OPEN_CHAT) openChat(event.sessionId);
    });
    if (!isRemote) showOsBalloon(heading, body);
  }
}

/** @param {string} sessionId */
async function openChat(sessionId) {
  try {
    await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
  } catch (e) {
    log(`open chat ${sessionId} failed: ${e}`);
    vscode.window.showWarningMessage(`Claude Notifier could not open that chat: ${e}`);
  }
}

/** @param {string} soundName @param {'finished'|'question'|'permission'} kind */
function playLocalSound(soundName, kind) {
  const soundPath = core.resolveSound(soundName, kind);
  if (DRY_RUN) {
    log(`dry run: would play ${soundPath}`);
    return;
  }
  if (IS_WIN) {
    const ps = `$s='${soundPath.replace(/'/g, "''")}'; if(Test-Path $s){(New-Object Media.SoundPlayer $s).PlaySync()}else{[console]::Beep(800,300)}`;
    exec(`powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`, { timeout: 15000, windowsHide: true });
  } else {
    execFile('afplay', [soundPath], { timeout: 15000 });
  }
}

/** @param {string} heading @param {string} body */
function showOsBalloon(heading, body) {
  if (DRY_RUN) {
    log(`dry run: would show balloon "${heading}" / "${body}"`);
    return;
  }
  if (IS_WIN) {
    const q = (/** @type {string} */ s) => s.replace(/'/g, "''");
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(4000,'${q(heading)}','${q(body)}',[System.Windows.Forms.ToolTipIcon]::None); Start-Sleep -Milliseconds 4500; $n.Dispose()`;
    exec(`powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`, { timeout: 15000, windowsHide: true });
  } else {
    const esc = (/** @type {string} */ s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    execFile('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(heading)}"`]);
  }
}

function playRemoteBell() {
  // Remote windows cannot play local audio; VS Code forwards BEL to the client.
  const term = vscode.workspace.getConfiguration('terminal.integrated');
  if (!term.get('enableBell')) term.update('enableBell', true, vscode.ConfigurationTarget.Global);
  vscode.commands.executeCommand('workbench.action.terminal.sendSequence', { text: '\u0007' });
}

// ---------------------------------------------------------------------------
// Status bar and commands
// ---------------------------------------------------------------------------

function updateStatusBar() {
  if (!statusBar) return;
  const muted = isMuted();
  const working = router ? router.working() : [];
  const icon = muted ? '$(mute)' : '$(unmute)';
  statusBar.text = working.length ? `${icon} Claude · ${working.length} working` : `${icon} Claude`;
  const lines = [`Claude Notifier — sound ${muted ? 'off' : 'on'} (click to toggle)`];
  if (working.length) {
    lines.push('', 'Still working in the background (no "finished" until done):');
    for (const w of working) lines.push(`• ${w.title} — ${w.waitingOn}`);
  }
  statusBar.tooltip = lines.join('\n');
}

function toggleSound() {
  const flag = path.join(HOOK_DIR, 'muted');
  if (isMuted()) {
    tryUnlink(flag);
    tryUnlink(path.join(HOOKS_ROOT, 'claude-notifier-muted'));
  } else {
    fs.mkdirSync(HOOK_DIR, { recursive: true });
    fs.writeFileSync(flag, '');
  }
  updateStatusBar();
  vscode.window.showInformationMessage(`Claude Notifier: ${isMuted() ? 'muted' : 'sound on'}`);
}

async function showLog() {
  const file = path.join(HOOK_DIR, 'notifier.log');
  if (!fs.existsSync(file)) {
    vscode.window.showInformationMessage('Claude Notifier has not logged any hook calls yet.');
    return;
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  const editor = await vscode.window.showTextDocument(doc, { preview: true });
  const end = doc.lineAt(Math.max(0, doc.lineCount - 1)).range.end;
  editor.revealRange(new vscode.Range(end, end));
}

function testNotification() {
  showNotification({ v: 1, ts: Date.now(), kind: 'finished', sessionId: '', cwd: '', title: 'Test notification from Claude Notifier' });
}

function deactivate() {
  watcher?.close();
  watcher = null;
  for (const t of intervals) clearInterval(t);
  intervals.length = 0;
  router?.dispose();
  // Only this window's marker goes. Hooks stay registered: they also serve
  // Claude Code in a terminal, and fall back to playing sounds themselves.
  tryUnlink(OWN_MARKER);
}

module.exports = { activate, deactivate };
