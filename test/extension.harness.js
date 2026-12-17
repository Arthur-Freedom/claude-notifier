'use strict';
// Runs src/extension.js inside a recording stand-in for the `vscode` API.
// Spawned by extension.test.js with USERPROFILE/HOME pointing at a temp
// folder, so the real ~/.claude is never touched.
// argv: <workspaceFolder> <runMs> <clickOpenChat: 1|0>
const Module = require('module');
const path = require('path');

const [workspaceFolder, runMs, click] = process.argv.slice(2);
const calls = [];
const record = (kind, ...args) => calls.push({ kind, args });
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
  return realLoad.call(this, request, ...rest);
};

const ext = require('../src/extension.js');
const context = { extensionPath: path.join(__dirname, '..'), subscriptions: [] };
try {
  ext.activate(context);
  record('activated');
} catch (e) {
  record('activateThrew', String(e && e.stack || e));
}
setTimeout(() => {
  record('statusBar', calls.statusBar ? calls.statusBar.text : null);
  ext.deactivate();
  process.stdout.write(JSON.stringify(calls));
  process.exit(0);
}, Number(runMs));
