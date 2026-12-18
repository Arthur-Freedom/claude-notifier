// @ts-check
'use strict';
/**
 * Installs Claude Notifier's hooks into ~/.claude and keeps them there.
 *
 * Differences from the original extension, on purpose:
 *   - Hooks run under Node (one shared, tested decision in hook/core.js)
 *     instead of three PowerShell copies; PowerShell took ~0.5 s just to start.
 *   - settings.json is only written when our three entries are actually wrong,
 *     with an atomic replace and a one-time backup. Other hooks keep their place.
 *   - Hooks are NOT removed when a VS Code window closes (the original did, so
 *     terminal sessions lost notifications whenever VS Code was closed).
 *     They are removed only by the uninstall script.
 *   - The old PowerShell hook paths become small forwarders to the Node hooks,
 *     so Claude Code sessions that started before the switch (and still hold
 *     the old command in their hook snapshot) get the new behaviour too.
 */

const fs = require('fs');
const path = require('path');

/**
 * Copied into ~/.claude/hooks/claude-notifier/. confirm.js is not a settings.json
 * hook: the Stop hook starts it (detached) to wait before ringing.
 */
const HOOK_FILES = ['core.js', 'on-stop.js', 'on-stop-failure.js', 'on-permission.js', 'on-question.js', 'confirm.js'];
/** Next to the installed hooks: the extension version that copied them. */
const VERSION_FILE = 'version';
/** legacy: the old PowerShell script name that forwards to this hook (none for new hooks). */
const HOOK_SPECS = [
  { event: 'Stop', file: 'on-stop.js', legacy: 'claude-notifier-on-stop' },
  // Runs instead of Stop when a turn ends on an API error (Claude Code >= 2.1.x).
  { event: 'StopFailure', file: 'on-stop-failure.js', legacy: '' },
  { event: 'PermissionRequest', file: 'on-permission.js', legacy: 'claude-notifier-on-permission' },
  { event: 'PreToolUse', file: 'on-question.js', legacy: 'claude-notifier-on-question', matcher: 'AskUserQuestion' },
];
/** Hook events this extension (old or new) ever wrote entries for. */
const NOTIFIER_EVENT_TYPES = ['Stop', 'StopFailure', 'PermissionRequest', 'PreToolUse', 'Notification', 'SubagentStop'];
const HOOK_TIMEOUT_SECONDS = 15;
/**
 * Exactly the hook scripts this extension (old or new) installs. Matching the
 * bare word "claude-notifier" would also catch unrelated hooks, e.g. anything
 * run from a checkout of this very project.
 */
const NOTIFIER_COMMAND = /[\\/]\.claude[\\/]hooks[\\/](claude-notifier[\\/]on-(stop|stop-failure|permission|question)\.js|claude-notifier-on-(stop|permission|question|notification)\.(ps1|js|sh))\b/i;

/** @param {string} p */
function forward(p) {
  return p.replace(/\\/g, '/');
}

/** @param {string} hookDir @param {string} file */
function hookCommand(hookDir, file) {
  return `node "${forward(path.join(hookDir, file))}"`;
}

/** @param {any} hook */
function isNotifierHook(hook) {
  return typeof hook?.command === 'string' && NOTIFIER_COMMAND.test(hook.command);
}

/** @param {any} entry */
function isNotifierEntry(entry) {
  return Array.isArray(entry?.hooks) && entry.hooks.some(isNotifierHook);
}

/**
 * An entry with our hooks taken out; null when nothing of the user's is left.
 * @param {any} entry
 */
function stripNotifierHooks(entry) {
  if (!isNotifierEntry(entry)) return entry;
  const rest = entry.hooks.filter((/** @type {any} */ h) => !isNotifierHook(h));
  return rest.length ? { ...entry, hooks: rest } : null;
}

/** @param {{matcher?: string, file: string}} spec @param {string} hookDir */
function desiredEntry(spec, hookDir) {
  /** @type {any} */
  const entry = {};
  if (spec.matcher) entry.matcher = spec.matcher;
  entry.hooks = [{ type: 'command', command: hookCommand(hookDir, spec.file), timeout: HOOK_TIMEOUT_SECONDS }];
  return entry;
}

/**
 * Pure: settings with exactly our hook entries. Every other entry, and the
 * order of everything, is kept; ours take the slot the old ones had.
 * @param {any} settings
 * @param {string} hookDir
 */
function withNotifierHooks(settings, hookDir) {
  const next = JSON.parse(JSON.stringify(settings ?? {}));
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
  /** @type {Record<string, number>} */
  const slot = {};
  /** Hook arrays this call emptied; arrays that were already empty are not ours to tidy. */
  const emptied = new Set();
  for (const type of NOTIFIER_EVENT_TYPES) {
    const list = next.hooks[type];
    if (!Array.isArray(list)) continue;
    const at = list.findIndex(isNotifierEntry);
    if (at !== -1) slot[type] = at;
    next.hooks[type] = list.map(stripNotifierHooks).filter((e) => e !== null);
    if (list.length > 0 && next.hooks[type].length === 0) emptied.add(type);
  }
  for (const spec of HOOK_SPECS) {
    const list = Array.isArray(next.hooks[spec.event]) ? next.hooks[spec.event] : [];
    const at = slot[spec.event] ?? list.length;
    list.splice(Math.min(at, list.length), 0, desiredEntry(spec, hookDir));
    next.hooks[spec.event] = list;
  }
  for (const type of emptied) {
    if (Array.isArray(next.hooks[type]) && next.hooks[type].length === 0) delete next.hooks[type];
  }
  return next;
}

/**
 * Pure: settings with every notifier hook entry removed (uninstall).
 * @param {any} settings
 */
function withoutNotifierHooks(settings) {
  const next = JSON.parse(JSON.stringify(settings ?? {}));
  if (!next.hooks || typeof next.hooks !== 'object') return next;
  let removedAny = false;
  for (const type of Object.keys(next.hooks)) {
    const list = next.hooks[type];
    if (!Array.isArray(list)) continue;
    next.hooks[type] = list.map(stripNotifierHooks).filter((/** @type {any} */ e) => e !== null);
    // Only arrays this call emptied go; an array that was already empty stays.
    if (list.length > 0 && next.hooks[type].length === 0) {
      delete next.hooks[type];
      removedAny = true;
    }
  }
  if (removedAny && Object.keys(next.hooks).length === 0) delete next.hooks;
  return next;
}

/**
 * Write a file atomically (temp file + rename). Windows can refuse the rename
 * while another process has the target open; then retry. Files that must never
 * be half-written (settings.json) pass inPlaceFallback=false and get an error
 * instead of a plain overwrite.
 * @param {string} file
 * @param {string} content
 * @param {{inPlaceFallback?: boolean}} [opts]
 */
function writeAtomic(file, content, opts = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastError = e;
      const until = Date.now() + 40;
      while (Date.now() < until) { /* brief spin; rare, and at most once per heartbeat */ }
    }
  }
  if (opts.inPlaceFallback === false) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw lastError;
  }
  fs.writeFileSync(file, content);
  try { fs.unlinkSync(tmp); } catch { /* already gone */ }
}

/** @param {string} raw */
function parseSettings(raw) {
  if (!raw.trim()) return { value: {} };
  try {
    const value = JSON.parse(raw.replace(/^﻿/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'does not hold a JSON object' };
    return { value };
  } catch (e) {
    return { error: `is not valid JSON (${/** @type {any} */ (e).message})` };
  }
}

/**
 * Make settings.json carry exactly our hook entries.
 *
 * Claude Code (and the user) also write this file. The content is re-read
 * right before the swap; if it changed meanwhile, the update starts over from
 * the new content instead of overwriting someone else's edit.
 * @param {string} settingsFile
 * @param {string} hookDir
 * @param {(settings: any, hookDir: string) => any} [transform]
 * @returns {{changed: boolean, error?: string}}
 */
function updateSettings(settingsFile, hookDir, transform = withNotifierHooks) {
  let target = settingsFile;
  try { target = fs.realpathSync(settingsFile); } catch { /* does not exist yet */ }
  for (let attempt = 0; attempt < 3; attempt++) {
    let raw = '';
    try {
      raw = fs.readFileSync(target, 'utf8');
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'ENOENT') return { changed: false, error: `cannot read ${settingsFile}: ${e}` };
    }
    const parsed = parseSettings(raw);
    // Never overwrite a settings file we cannot parse: that would destroy it.
    if (parsed.error) return { changed: false, error: `${settingsFile} ${parsed.error}; left untouched` };
    const next = transform(parsed.value, hookDir);
    if (JSON.stringify(next) === JSON.stringify(parsed.value)) return { changed: false };
    let now = '';
    try { now = fs.readFileSync(target, 'utf8'); } catch { /* still absent */ }
    if (now !== raw) continue; // someone else wrote it just now: redo from their version
    const backup = `${settingsFile}.claude-notifier-backup`;
    if (raw && !fs.existsSync(backup)) fs.writeFileSync(backup, raw);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      writeAtomic(target, `${JSON.stringify(next, null, 2)}\n`, { inPlaceFallback: false });
    } catch (e) {
      return { changed: false, error: `could not replace ${settingsFile}: ${e}` };
    }
    return { changed: true };
  }
  return { changed: false, error: `${settingsFile} kept changing while being updated; will retry later` };
}

/**
 * Numeric order of two "x.y.z" versions (anything after - or + is ignored), so
 * 99.10.0 is newer than 99.9.0. Returns -1, 0 or 1.
 * @param {string} a @param {string} b
 */
function compareVersions(a, b) {
  const parts = (/** @type {string} */ v) => String(v).trim().split(/[-+]/)[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The version stamp next to the installed hooks; '' when missing or not a version. @param {string} hookDir */
function installedHookVersion(hookDir) {
  try {
    const v = fs.readFileSync(path.join(hookDir, VERSION_FILE), 'utf8').trim();
    return /^\d+(\.\d+)*([-+].*)?$/.test(v) ? v : '';
  } catch {
    return '';
  }
}

/**
 * Copy the bundled hook scripts into ~/.claude/hooks/claude-notifier/ when
 * they differ, and stamp them with this extension's version.
 *
 * Never downgrades: windows not yet reloaded after an update still run the
 * old version, and each window re-checks every minute. Without the stamp an
 * old and a new window put their own hooks back in turn, every minute. A
 * missing stamp counts as older. Without a version (tests), files are copied
 * as before and the stamp is left alone.
 *
 * A file missing from the bundle is skipped and reported, never thrown: one
 * absent file must not stop the others, or the settings.json update after it.
 * @param {string} srcDir
 * @param {string} hookDir
 * @param {string} [version] this extension's version (package.json)
 * @returns {{copied: string[], skipped: string[], missing: string[], installedVersion: string}}
 *   skipped: files that differ but were left, because a newer version installed them
 */
function copyHookFiles(srcDir, hookDir, version = '') {
  fs.mkdirSync(hookDir, { recursive: true });
  const installedVersion = installedHookVersion(hookDir);
  const stamp = path.join(hookDir, VERSION_FILE);
  /** A window on a newer version owns the hooks (read fresh: windows copy at the same time). */
  const newerOwnsThem = () => {
    const now = installedHookVersion(hookDir);
    return !!version && !!now && compareVersions(version, now) < 0;
  };
  const newerInstalled = newerOwnsThem();
  // Claim before copying: an older window copying at this moment sees the
  // stamp at its next file and stops. If this run is cut short, the next run
  // (same version) copies whatever still differs.
  if (version && !newerInstalled && installedVersion !== version && !newerOwnsThem()) writeAtomic(stamp, `${version}\n`);
  const copied = [];
  const skipped = [];
  const missing = [];
  for (const name of HOOK_FILES) {
    let src;
    try {
      src = fs.readFileSync(path.join(srcDir, name), 'utf8');
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'ENOENT') throw e;
      missing.push(name);
      continue;
    }
    const dest = path.join(hookDir, name);
    let cur = null;
    try { cur = fs.readFileSync(dest, 'utf8'); } catch { /* new */ }
    if (cur === src) continue;
    if (newerInstalled || newerOwnsThem()) {
      skipped.push(name);
      continue;
    }
    writeAtomic(dest, src);
    copied.push(name);
  }
  return { copied, skipped, missing, installedVersion };
}

/**
 * Forwarder written at an old hook path.
 * @param {string} file target Node hook file name, e.g. on-stop.js
 * @param {'ps1'|'js'} ext
 */
function legacyForwarder(file, ext) {
  if (ext === 'ps1') {
    return [
      '# Claude Notifier: forwards to the Node hook in .\\claude-notifier\\.',
      '# Kept for Claude Code sessions that started before the switch and still',
      '# run this path. Harmless; rewritten by the extension if deleted.',
      "$ErrorActionPreference = 'SilentlyContinue'",
      '[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false',
      '$OutputEncoding = New-Object System.Text.UTF8Encoding $false',
      '$raw = [Console]::In.ReadToEnd()',
      `$raw | & node (Join-Path $PSScriptRoot 'claude-notifier\\${file}')`,
      'exit 0',
      '',
    ].join('\r\n');
  }
  return [
    '#!/usr/bin/env node',
    '// Claude Notifier: forwards to the Node hook in ./claude-notifier/ (kept for older sessions).',
    `require(require('path').join(__dirname, 'claude-notifier', '${file}'));`,
    '',
  ].join('\n');
}

/**
 * @param {string} hooksRoot ~/.claude/hooks
 * @param {NodeJS.Platform} [platform]
 */
function writeLegacyForwarders(hooksRoot, platform = process.platform) {
  const ext = platform === 'win32' ? 'ps1' : 'js';
  const written = [];
  for (const spec of HOOK_SPECS) {
    if (!spec.legacy) continue;
    const dest = path.join(hooksRoot, `${spec.legacy}.${ext}`);
    const content = legacyForwarder(spec.file, ext);
    let cur = null;
    try { cur = fs.readFileSync(dest, 'utf8'); } catch { /* new */ }
    if (cur !== content) {
      writeAtomic(dest, content);
      written.push(path.basename(dest));
    }
  }
  return written;
}

/**
 * Full install, run on every activation. Idempotent; touches nothing that is
 * already right.
 * @param {{bundledHookDir: string, hookDir: string, hooksRoot: string, settingsFile: string, platform?: NodeJS.Platform, version?: string}} o
 *   version: this extension's version; hook files are never replaced by an older one
 */
function installHooks(o) {
  const { copied, skipped, missing, installedVersion } = copyHookFiles(o.bundledHookDir, o.hookDir, o.version);
  const forwarders = writeLegacyForwarders(o.hooksRoot, o.platform);
  // Carry over a mute set with the old extension.
  const legacyMuted = path.join(o.hooksRoot, 'claude-notifier-muted');
  if (fs.existsSync(legacyMuted) && !fs.existsSync(path.join(o.hookDir, 'muted'))) fs.writeFileSync(path.join(o.hookDir, 'muted'), '');
  const settings = updateSettings(o.settingsFile, o.hookDir);
  return { copied, skipped, missing, installedVersion, forwarders, settings };
}

/**
 * Remove leftovers of the old extension that nothing reads any more. Only
 * called when no old extension window is still running.
 * @param {string} hooksRoot
 */
function removeLegacyLeftovers(hooksRoot) {
  const removed = [];
  for (const name of ['claude-signal', 'claude-notifier-config.json', 'claude-notifier-muted',
    'claude-notifier-on-notification.ps1', 'claude-notifier-on-notification.js', 'claude-notifier-on-notification.sh']) {
    try { fs.unlinkSync(path.join(hooksRoot, name)); removed.push(name); } catch { /* not there */ }
  }
  const legacyActive = path.join(hooksRoot, 'claude-notifier-active.d');
  try { fs.rmSync(legacyActive, { recursive: true, force: true }); } catch { /* not there */ }
  return removed;
}

module.exports = {
  HOOK_FILES,
  HOOK_SPECS,
  VERSION_FILE,
  compareVersions,
  installedHookVersion,
  hookCommand,
  isNotifierHook,
  isNotifierEntry,
  withNotifierHooks,
  withoutNotifierHooks,
  updateSettings,
  copyHookFiles,
  legacyForwarder,
  writeLegacyForwarders,
  installHooks,
  removeLegacyLeftovers,
  writeAtomic,
};
