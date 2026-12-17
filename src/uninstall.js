// @ts-check
'use strict';
// Run by VS Code (`vscode:uninstall`) after the extension is fully removed:
// takes the notifier hooks out of ~/.claude/settings.json and deletes its files.
const fs = require('fs');
const os = require('os');
const path = require('path');
const install = require('./install');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const HOOKS_ROOT = path.join(CLAUDE_DIR, 'hooks');

try {
  install.updateSettings(path.join(CLAUDE_DIR, 'settings.json'), '', (s) => install.withoutNotifierHooks(s));
} catch (e) {
  console.error(`claude-notifier uninstall: settings.json not updated: ${e}`);
}
for (const spec of install.HOOK_SPECS) {
  for (const ext of ['.ps1', '.js', '.sh']) {
    try { fs.unlinkSync(path.join(HOOKS_ROOT, `${spec.legacy}${ext}`)); } catch { /* not there */ }
  }
}
install.removeLegacyLeftovers(HOOKS_ROOT);
try { fs.rmSync(path.join(HOOKS_ROOT, 'claude-notifier'), { recursive: true, force: true }); } catch { /* not there */ }
