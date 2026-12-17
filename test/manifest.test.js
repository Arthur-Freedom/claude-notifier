'use strict';
// What VS Code reads from package.json before any of our code runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');

test('runs in Restricted Mode windows (folders not marked as trusted)', () => {
  // Without this VS Code disables the extension in such windows: no status
  // bar, no window marker, so that window can never own its chats' events.
  // The extension never reads or runs workspace content, so it is safe there.
  assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, true);
});

test('starts on its own once VS Code has finished starting', () => {
  assert.deepEqual(pkg.activationEvents, ['onStartupFinished']);
});
