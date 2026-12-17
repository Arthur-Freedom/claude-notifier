'use strict';
// Evidence script (README "How it decides"): for sampled real turns, cut the
// transcript right after the turn's last line (where its Stop fires), scan
// backwards with the turn's promptId, and compare with the turn's first entry.
// Usage: node scripts/validate-turn-starts.js @list-of-transcripts.txt
const fs = require('fs');
const core = require('../hook/core.js');
const files = fs.readFileSync(process.argv[2].replace(/^@/, ''), 'utf8').split(/\r?\n/).filter(Boolean);
const TMP = require('path').join(require('os').tmpdir(), 'cn-validate-turns.jsonl');
const TAIL = 6 * 1024 * 1024;
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const turns = [];
for (const f of files) {
  let buf; try { buf = fs.readFileSync(f); } catch { continue; }
  const info = new Map(); // promptId -> {truth, endByte}
  let off = 0;
  while (off < buf.length) {
    let nl = buf.indexOf(0x0a, off); if (nl === -1) nl = buf.length;
    const head = buf.toString('utf8', off, Math.min(nl, off + 400));
    const m = /"promptId":"([^"]+)"/.exec(head);
    if (m && head.includes('"type":"user"')) {
      let o = null; try { o = JSON.parse(buf.toString('utf8', off, nl)); } catch {}
      if (o && !o.isSidechain && o.promptId === m[1]) {
        const t = info.get(o.promptId) ?? { truth: null, decided: false, endByte: 0 };
        if (!t.decided) { const k = core.promptKind(o); if (k) { t.truth = k; t.decided = true; } }
        t.endByte = nl + 1;
        info.set(o.promptId, t);
      }
    }
    off = nl + 1;
  }
  for (const [pid, t] of info) if (t.truth) turns.push({ f, pid, ...t });
}
const wake = turns.filter((t) => t.truth === 'wake'), human = turns.filter((t) => t.truth === 'human');
const pick = (a, n) => a.map((x) => [rnd(), x]).sort((p, q) => p[0] - q[0]).slice(0, n).map((p) => p[1]);
const sample = [...pick(wake, 400), ...pick(human, 400)];
const res = { n: 0, agree: 0, null: 0, wrong: 0, boundaryFound: 0 };
const wrongs = [];
for (const t of sample) {
  const fd = fs.openSync(t.f, 'r');
  const start = Math.max(0, t.endByte - TAIL);
  const b = Buffer.alloc(t.endByte - start); fs.readSync(fd, b, 0, b.length, start); fs.closeSync(fd);
  // drop a cut-off first line
  const first = start > 0 ? b.indexOf(0x0a) + 1 : 0;
  fs.writeFileSync(TMP, b.subarray(first));
  const s = core.scanTranscript(TMP, { promptId: t.pid, timeBudgetMs: 60000 });
  res.n++;
  if (s.foundHumanPrompt) res.boundaryFound++;
  if (s.turnStart === t.truth) res.agree++;
  else if (s.turnStart === null) { res.null++; wrongs.push({ ...t, got: null }); }
  else { res.wrong++; wrongs.push({ ...t, got: s.turnStart }); }
}
fs.unlinkSync(TMP);
console.log(`turns with a known start: ${turns.length} (wake ${wake.length}, human ${human.length}); sampled ${sample.length}`);
console.log(res);
for (const w of wrongs.slice(0, 10)) console.log('  mismatch', w.f.split('/').pop().slice(0, 8), w.pid.slice(0, 8), 'truth', w.truth, 'got', w.got);
