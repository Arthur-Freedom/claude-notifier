'use strict';
// Spawned twice by claim.test.js: at agreed instants, claim each event file with
// src/claim.js and print the ones this process won. Each file has its own
// starting gun, so both racers hit it at the same millisecond.
// argv: <dir> <startAt> <count> <gapMs>
const path = require('path');
const { claim } = require('../src/claim');

const [dir, startAt, count, gapMs] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5])];
const won = [];
for (let i = 0; i < count; i++) {
  const until = startAt + i * gapMs;
  while (Date.now() < until) { /* spin to the shared instant */ }
  if (claim(path.join(dir, `e${i}.json`))) won.push(i);
}
process.stdout.write(JSON.stringify(won));
