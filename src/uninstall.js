// @ts-check
'use strict';
// Run by VS Code (`vscode:uninstall`) after the extension is fully removed:
// takes the notifier hooks out of ~/.claude/settings.json and deletes its files.
//
// The files go only once settings.json no longer runs them. If settings.json
// cannot be updated (another program holds it open, it is not valid JSON),
// deleting the files would leave every Claude Code session running a missing
// script at every turn end ("Cannot find module"). Then they stay: harmless.
const fs = require('fs');
const os = require('os');
const path = require('path');
const install = require('./install');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const HOOKS_ROOT = path.join(CLAUDE_DIR, 'hooks');
const SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');
const HOOK_DIR = path.join(HOOKS_ROOT, 'claude-notifier');
/** settings.json may be held open briefly (an editor saving, a backup or virus scan). */
const ATTEMPTS = 5;
const RETRY_DELAY_MS = 400;

/** @param {number} ms */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** @returns {{changed: boolean, error?: string}} */
function removeFromSettings() {
  /** @type {{changed: boolean, error?: string}} */
  let r = { changed: false, error: 'not tried' };
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt > 0) sleep(RETRY_DELAY_MS);
    try {
      r = install.updateSettings(SETTINGS_FILE, '', (s) => install.withoutNotifierHooks(s));
    } catch (e) {
      r = { changed: false, error: String(e) };
    }
    if (!r.error) return r;
  }
  return r;
}

function removeFiles() {
  for (const spec of install.HOOK_SPECS) {
    if (!spec.legacy) continue;
    for (const ext of ['.ps1', '.js', '.sh']) {
      try { fs.unlinkSync(path.join(HOOKS_ROOT, `${spec.legacy}${ext}`)); } catch { /* not there */ }
    }
  }
  install.removeLegacyLeftovers(HOOKS_ROOT);
  try { fs.rmSync(HOOK_DIR, { recursive: true, force: true }); } catch { /* not there */ }
}

const result = removeFromSettings();
if (result.error) {
  console.error(`claude-notifier uninstall: could not take the notifier hooks out of ${SETTINGS_FILE}: ${result.error}. `
    + `The hook files are kept so Claude Code does not fail on a missing script. Remove the entries that run `
    + `.claude/hooks/claude-notifier/on-*.js from settings.json, then delete ${HOOK_DIR}.`);
} else {
  removeFiles();
}
