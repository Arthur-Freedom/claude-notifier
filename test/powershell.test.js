'use strict';
// Chat titles reach PowerShell (tray balloon, sound path). These run the real
// powershell.exe, so a quoting mistake shows up as a wrong string or an error.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const core = require('../hook/core');

const IS_WIN = process.platform === 'win32';
const NASTY = [
  'the user\u2019s app',                 // typographic apostrophe: ends a '...' string in PowerShell
  '\u2018quoted\u2019 and \u201Alow\u201B',
  "it's plain",
  'dollar $env:USERNAME and $(Get-Date) and `backtick`',
  '\u201Cdouble\u201D "quotes" ; exit 7',
  'emoji \u{1F680} and \u00E9t\u00E9 and \u4E2D\u6587',
];

/** Run a PowerShell script (as the hook does: -EncodedCommand) and return stdout as UTF-8. */
function runPs(script) {
  const prelude = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ';
  const encoded = Buffer.from(prelude + script, 'utf16le').toString('base64');
  return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
}

test('psLiteral carries any title into PowerShell unchanged', { skip: !IS_WIN }, () => {
  const script = NASTY.map((t) => `Write-Output ${core.psLiteral(t)}`).join('; ');
  const out = runPs(script).replace(/\r/g, '').split('\n').slice(0, NASTY.length);
  assert.deepEqual(out, NASTY);
});

test("the old '...' escaping broke on a typographic apostrophe (why psLiteral exists)", { skip: !IS_WIN }, () => {
  const old = (s) => `'${s.replace(/'/g, "''")}'`;
  let out = '';
  try { out = runPs(`Write-Output ${old('the user\u2019s app')}`); } catch (e) { out = `error: ${e.message}`; }
  assert.notEqual(out.trim(), 'the user\u2019s app');
});

test('the balloon script holds no raw title text, only base64', () => {
  const script = core.windowsNotifyScript({ soundPath: 'C:\\Windows\\Media\\tada.wav', heading: 'Claude finished', body: 'the user\u2019s $(app)', wantSound: true, wantPopup: true });
  assert.ok(!script.includes('\u2019'), 'raw title leaked into the script');
  assert.ok(!script.includes('$(app)'), 'raw title leaked into the script');
  assert.match(script, /ShowBalloonTip\(4000,\(\[Text\.Encoding\]::UTF8/);
  assert.equal(core.windowsNotifyScript({ soundPath: 'x', heading: 'h', body: 'b', wantSound: false, wantPopup: false }), '');
});
