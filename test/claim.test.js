'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { claim, release } = require('../src/claim');

const tempDirs = [];
test.after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });
const eventsDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-claim-')); tempDirs.push(d); return d; };

/** Two processes claim the same files at the same instants. */
function race(dir, count) {
  const startAt = Date.now() + 1200;
  const racer = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'claim.racer.js'), dir, String(startAt), String(count), '4']);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('exit', () => { try { resolve(JSON.parse(out)); } catch (e) { reject(e); } });
  });
  return Promise.all([racer(), racer()]);
}

test('two windows claiming one event at the same instant: exactly one gets it, every time', async () => {
  // A rename is not enough on Windows: when both processes open the file before
  // either renames it, both renames succeed (82 of 400 raced files went to both).
  const dir = eventsDir();
  const count = 300;
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dir, `e${i}.json`), '{"title":"CLAUDE-TEST-DELETE-ME"}');
  const [a, b] = await race(dir, count);
  const inA = new Set(a);
  assert.deepEqual(b.filter((i) => inA.has(i)), [], 'claimed by both windows');
  assert.equal(new Set([...a, ...b]).size, count, 'every event claimed by someone');
});

test('a claimed event is gone for everyone; one already finished is not claimed again', () => {
  const dir = eventsDir();
  const file = path.join(dir, 'e.json');
  fs.writeFileSync(file, '{}');
  const lock = claim(file);
  assert.ok(lock);
  assert.equal(claim(file), null, 'a second window while the first holds it');
  release(file, lock);
  assert.deepEqual(fs.readdirSync(dir), [], 'event and lock removed');
  // A window that read the event before it was taken, and tries only now.
  assert.equal(claim(file), null);
  assert.deepEqual(fs.readdirSync(dir), [], 'no lock left behind');
});
