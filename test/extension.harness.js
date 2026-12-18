'use strict';
// Runs src/extension.js inside a recording stand-in for the `vscode` API.
// Spawned by extension.test.js with USERPROFILE/HOME pointing at a temp
// folder, so the real ~/.claude is never touched.
// argv: <workspaceFolder> <runMs> <clickOpenChat: 1|0>
// It creates no temp folders of its own; everything it writes lands in the
// fake home, which the calling test deletes.
//
// Optional environment, for tests:
//   CN_EXT_ROOT                  run the extension bundle in this folder (e.g. an "older" copy)
//   CN_TEST_STUB_CHILD_PROCESS=1 every child_process function is recorded and nothing is
//                                ever started, so a window without the dry run can be
//                                watched building its PowerShell without making a sound
//   CN_TEST_EVENT_READ_PAUSE_MS  after first reading each event file, block this long
//                                (an extension host busy at the worst moment)
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const [workspaceFolder, runMs, click] = process.argv.slice(2);
const calls = [];
const record = (kind, ...args) => calls.push({ kind, args });

const STUB_CHILD_PROCESS = process.env.CN_TEST_STUB_CHILD_PROCESS === '1';
const fakeChild = () => ({ pid: 0, on() { return this; }, once() { return this; }, unref() {}, kill() {}, stdout: null, stderr: null });
const lastCallback = (args) => [...args].reverse().find((a) => typeof a === 'function');
const childProcessStub = {
  exec: (cmd, ...rest) => { record('exec', cmd); const cb = lastCallback(rest); if (cb) setImmediate(() => cb(null, '', '')); return fakeChild(); },
  execFile: (file, ...rest) => { record('execFile', file, Array.isArray(rest[0]) ? rest[0] : []); const cb = lastCallback(rest); if (cb) setImmediate(() => cb(null, '', '')); return fakeChild(); },
  spawn: (cmd, args) => { record('spawn', cmd, args ?? []); return fakeChild(); },
  fork: (mod, args) => { record('fork', mod, args ?? []); return fakeChild(); },
  execSync: (cmd) => { record('execSync', cmd); return ''; },
  execFileSync: (file, args) => { record('execFileSync', file, args ?? []); return ''; },
  spawnSync: (cmd, args) => { record('spawnSync', cmd, args ?? []); return { status: 0, stdout: '', stderr: '', output: [] }; },
};

const pauseMs = Number(process.env.CN_TEST_EVENT_READ_PAUSE_MS) || 0;
if (pauseMs) {
  const realRead = fs.readFileSync;
  const paused = new Set();
  fs.readFileSync = function readFileSync(file, ...rest) {
    const out = realRead.call(this, file, ...rest);
    const name = String(file);
    if (/[\\/]events[\\/][^\\/]+\.json$/.test(name) && !paused.has(name)) {
      paused.add(name);
      record('paused', path.basename(name));
      const until = Date.now() + pauseMs;
      while (Date.now() < until) { /* the extension host is busy */ }
    }
    return out;
  };
}
const disposable = { dispose() {} };
const config = { 'claudeNotifier.doneDebounceMs': 0 };

const vscode = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1 },
  env: { remoteName: undefined },
  Uri: { file: (p) => ({ fsPath: p }) },
  window: {
    createOutputChannel: () => ({ appendLine: (l) => record('log', l), dispose() {} }),
    createStatusBarItem: () => {
      const item = { text: '', tooltip: '', command: '', show() {}, dispose() {} };
      calls.statusBar = item;
      return item;
    },
    // Real VS Code resolves to the clicked action, or undefined if dismissed.
    showInformationMessage: (msg, ...actions) => {
      record('info', msg, actions);
      return Promise.resolve(click === '1' && actions.includes('Open chat') ? 'Open chat' : undefined);
    },
    showWarningMessage: (msg) => { record('warning', msg); return Promise.resolve(undefined); },
  },
  commands: {
    registerCommand: (id) => { record('registerCommand', id); return disposable; },
    executeCommand: (id, ...args) => { record('executeCommand', id, ...args); return Promise.resolve(); },
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: workspaceFolder } }],
    getConfiguration: (section) => ({
      get: (key, def) => (`${section}.${key}` in config ? config[`${section}.${key}`] : def),
      update: () => Promise.resolve(),
    }),
    onDidChangeConfiguration: () => disposable,
    onDidChangeWorkspaceFolders: () => disposable,
  },
};

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'vscode') return vscode;
  if (STUB_CHILD_PROCESS && (request === 'child_process' || request === 'node:child_process')) return childProcessStub;
  return realLoad.call(this, request, ...rest);
};

const ROOT = process.env.CN_EXT_ROOT || path.join(__dirname, '..');
const ext = require(path.join(ROOT, 'src', 'extension.js'));
const context = { extensionPath: ROOT, subscriptions: [] };
try {
  ext.activate(context);
  record('activated');
} catch (e) {
  record('activateThrew', String(e && e.stack || e));
}
// Tells the test this window is watching for events (its marker may be
// impossible to write on purpose).
try {
  const ready = path.join(os.homedir(), 'harness-ready');
  fs.mkdirSync(ready, { recursive: true });
  fs.writeFileSync(path.join(ready, String(process.pid)), '');
} catch (e) {
  record('readyFailed', String(e));
}
setTimeout(() => {
  record('statusBar', calls.statusBar ? calls.statusBar.text : null);
  ext.deactivate();
  process.stdout.write(JSON.stringify(calls));
  process.exit(0);
}, Number(runMs));
