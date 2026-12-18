'use strict';
// Taking an event file for one VS Code window alone. Pure fs, no vscode, so
// test/claim.test.js can race real processes against it.
const fs = require('fs');

/**
 * Take the event file for this window alone, by creating <event>.claim
 * exclusively: of windows racing for it exactly one can. Not a rename: on
 * Windows two processes that both open the file before either renames it both
 * succeed (82 of 400 raced files claimed twice, 0 with an exclusive create).
 * An event already gone was taken and finished by another window.
 * @param {string} file
 * @param {(message: string) => void} [log]
 * @returns {string|null} the lock's path, or null
 */
function claim(file, log = () => {}) {
  const lock = `${file}.claim`;
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (e) {
    const code = /** @type {any} */ (e)?.code;
    if (code !== 'EEXIST') log(`could not claim ${file} (will retry): ${e}`);
    return null;
  }
  try { fs.writeSync(fd, String(process.pid)); } catch { /* the lock is the file, not its text */ } finally { fs.closeSync(fd); }
  if (fs.existsSync(file)) return lock;
  tryUnlink(lock);
  return null;
}

/**
 * Remove a claimed event, then its lock. The lock stays while the event
 * cannot be deleted (a virus scan holds it), so no other window takes it
 * again; the 10-minute cleanup removes both.
 * @param {string} file @param {string} lock
 */
function release(file, lock) {
  if (tryUnlink(file)) tryUnlink(lock);
}

/** @param {string} file @returns {boolean} whether it is gone now */
function tryUnlink(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    return /** @type {any} */ (e)?.code === 'ENOENT';
  }
}

module.exports = { claim, release, tryUnlink };
