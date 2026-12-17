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

/** Marker refresh + hook re-check. Tests shorten it via the environment. */
const HEARTBEAT_MS = Number(process.env.CLAUDE_NOTIFIER_HEARTBEAT_MS) || 60 * 1000;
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

/** @type {string} */
let extensionPath = '';
let nodeMissing = false;
/** Last hook-setup problem shown to the user, so the heartbeat does not repeat it. */
let lastSetupWarning = '';

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  extensionPath = context.extensionPath;
  output = vscode.window.createOutputChannel('Claude Notifier');
  context.subscriptions.push(output);
  core = require(path.join(extensionPath, 'hook', 'core.js'));

  router = new SessionRouter({
    notify: safeNotify,
    onChange: updateStatusBar,
    debounceMs: () => vscode.workspace.getConfiguration('claudeNotifier').get('doneDebounceMs', 2000),
  });
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'claudeNotifier.toggleSound';
  statusBar.show();
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeNotifier.toggleSound', toggleSound),
    vscode.commands.registerCommand('claudeNotifier.showLog', showLog),
    vscode.commands.registerCommand('claudeNotifier.testNotification', testNotification),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeNotifier')) step('sync config', syncConfig);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => step('window marker', writeMarker)),
  );

  // Each step on its own: one failing must not stop the others, and the
  // heartbeat retries the ones that matter.
  intervals.push(setInterval(heartbeat, HEARTBEAT_MS));
  step('install hooks', () => setUpHooks(false));
  step('sync config', syncConfig);
  step('window marker', writeMarker);
  step('remove dead window markers', removeDeadMarkers);
  step('watch events', startWatching);
  checkNode();
  updateStatusBar();
}

/** @param {string} what @param {() => void} fn */
function step(what, fn) {
  try {
    fn();
  } catch (e) {
    log(`${what} failed: ${/** @type {any} */ (e)?.stack ?? e}`);
  }
}

/**
 * Every minute: keep this window's marker fresh, and put the hooks back if
 * anything took them away (an old extension window shutting down, a hand edit
 * of settings.json). Both are idempotent and touch nothing that is right.
 */
function heartbeat() {
  step('window marker', writeMarker);
  step('re-check hooks', () => setUpHooks(true));
  step('remove dead window markers', removeDeadMarkers);
  updateStatusBar();
}

/** @param {boolean} periodic */
function setUpHooks(periodic) {
  const r = install.installHooks({
    bundledHookDir: path.join(extensionPath, 'hook'),
    hookDir: HOOK_DIR,
    hooksRoot: HOOKS_ROOT,
    settingsFile: SETTINGS_FILE,
  });
  const changed = r.copied.length > 0 || r.forwarders.length > 0 || r.settings.changed;
  if (!periodic || changed) {
    const what = `hooks: copied [${r.copied.join(', ')}], forwarders [${r.forwarders.join(', ')}], settings.json ${r.settings.changed ? 'updated' : 'already right'}`;
    log(periodic ? `restored ${what} (something had removed them)` : what);
    if (periodic) core.appendLog(core.pathsFor(HOOK_DIR), { source: 'extension', window: process.pid, action: `restored ${what}` });
  }
  if (r.settings.error) {
    log(`settings.json: ${r.settings.error}`);
    if (r.settings.error !== lastSetupWarning) {
      lastSetupWarning = r.settings.error;
      vscode.window.showWarningMessage(`Claude Notifier could not register its hooks: ${r.settings.error}`);
    }
  } else {
    lastSetupWarning = '';
  }
  if (!core.legacyExtensionAlive(core.pathsFor(HOOK_DIR))) {
    const removed = install.removeLegacyLeftovers(HOOKS_ROOT);
    if (removed.length) log(`removed old leftovers: ${removed.join(', ')}`);
  }
}

/** Markers of windows whose process is gone (crashes). Hung-but-alive ones stay. */
function removeDeadMarkers() {
  const dir = path.dirname(OWN_MARKER);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const pid = Number.parseInt(name, 10);
    if (String(pid) !== name || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (/** @type {any} */ (e).code === 'ESRCH') tryUnlink(path.join(dir, name));
    }
  }
}

function checkNode() {
  execFile('node', ['--version'], { timeout: 5000, windowsHide: true }, (err) => {
    if (!err) return;
    nodeMissing = true;
    updateStatusBar();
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
    try {
      handleEventFile(dir, name, now, instances);
    } catch (e) {
      // One bad event must not stop the rest of the batch.
      log(`event ${name} failed: ${/** @type {any} */ (e)?.stack ?? e}`);
      audit({ action: `error handling event: ${e}` });
    }
  }
}

/**
 * @param {string} dir @param {string} name @param {number} now
 * @param {{pid: number, folders: string[]}[]} instances
 */
function handleEventFile(dir, name, now, instances) {
  const file = path.join(dir, name);
  if (!name.endsWith('.json') || seen.has(name)) {
    if (removeIfOlderThan(file, EVENT_MAX_AGE_MS, now)) audit({ action: `removed unclaimed event ${name}` });
    return;
  }
  seen.add(name);
  let event;
  try {
    event = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log(`unreadable event ${name}: ${e}`);
    return;
  }
  const owner = chooseOwner(event.cwd ?? '', instances);
  if (owner !== null && owner !== process.pid) return;
  tryUnlink(file);
  if (now - Number(event.ts) > EVENT_STALE_MS) {
    const age = Math.round((now - Number(event.ts)) / 1000);
    log(`dropped stale ${event.kind} for "${event.title}" (${age} s old)`);
    audit({ kind: event.kind, title: event.title, action: `dropped: ${age} s old` });
    return;
  }
  log(`${event.kind}: "${event.title}" (${event.reason ?? ''})`);
  router.handle(event);
}

/** What the extension did, appended to the same notifier.log the hooks write. */
function audit(entry) {
  try {
    core.appendLog(core.pathsFor(HOOK_DIR), { source: 'extension', window: process.pid, ...entry });
  } catch { /* logging must never break anything */ }
}

/** @param {string} file @param {number} maxAge @param {number} now */
function removeIfOlderThan(file, maxAge, now) {
  try {
    if (now - fs.statSync(file).mtimeMs > maxAge) {
      fs.unlinkSync(file);
      return true;
    }
  } catch { /* gone */ }
  return false;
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
function safeNotify(event) {
  try {
    showNotification(event);
  } catch (e) {
    log(`showing ${event?.kind} failed: ${/** @type {any} */ (e)?.stack ?? e}`);
    audit({ kind: event?.kind, title: event?.title, action: `error showing: ${e}` });
  }
}

/** @param {import('./router').NotifierEvent} event */
function showNotification(event) {
  const kind = /** @type {'finished'|'question'|'permission'} */ (event.kind);
  const spec = KIND_SETTINGS[kind];
  if (!spec) return;
  if (isMuted()) {
    log(`muted: ${event.kind} for "${event.title}"`);
    audit({ kind, title: event.title, session: String(event.sessionId).slice(0, 8), action: 'muted' });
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
    vscode.window.showInformationMessage(message, ...actions).then(
      (choice) => { if (choice === OPEN_CHAT) openChat(event.sessionId); },
      (e) => log(`notification failed: ${e}`),
    );
    if (!isRemote) showOsBalloon(heading, body);
  }
  audit({ kind, title: event.title, session: String(event.sessionId).slice(0, 8), action: `shown (${level})` });
}

/** Run a PowerShell snippet hidden; failures go to the output channel. @param {string} what @param {string} ps */
function powershell(what, ps) {
  exec(`powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`, { timeout: 15000, windowsHide: true }, (err) => {
    if (err) log(`${what} failed: ${err.message}`);
  });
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
    powershell('sound', `$s='${soundPath.replace(/'/g, "''")}'; if(Test-Path $s){(New-Object Media.SoundPlayer $s).PlaySync()}else{[console]::Beep(800,300)}`);
  } else {
    execFile('afplay', [soundPath], { timeout: 15000 }, (err) => { if (err) log(`sound failed: ${err.message}`); });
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
    powershell('balloon', `Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(4000,'${q(heading)}','${q(body)}',[System.Windows.Forms.ToolTipIcon]::None); Start-Sleep -Milliseconds 4500; $n.Dispose()`);
  } else {
    const esc = (/** @type {string} */ s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    execFile('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(heading)}"`], (err) => { if (err) log(`notification failed: ${err.message}`); });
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
  const icon = nodeMissing ? '$(warning)' : muted ? '$(mute)' : '$(unmute)';
  statusBar.text = working.length ? `${icon} Claude · ${working.length} working` : `${icon} Claude`;
  const lines = [`Claude Notifier — sound ${muted ? 'off' : 'on'} (click to toggle)`];
  if (nodeMissing) lines.unshift('⚠ "node" is not on PATH: Claude Code cannot run the notifier hooks.');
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
