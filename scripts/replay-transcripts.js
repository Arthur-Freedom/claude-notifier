// Evidence script (README "Evidence"): replays real Claude Code transcripts.
// For each main-thread turn end: what background work was still in flight, and
// what came next — the chat waking itself (task notification), meaning a
// "finished" there was false, or the human typing.
// Usage: node scripts/replay-transcripts.js <transcript.jsonl> [...]
const fs = require('fs');
const out = {}; const bump = (k, v) => { (out[k] ||= []).push(v); };
for (const f of process.argv.slice(2)) {
  const ev = []; const inflight = new Map(); let lastHuman = 0;
  for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!l) continue; let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.isSidechain) continue;
    const t = Date.parse(o.timestamp || '') || 0; const r = o.toolUseResult;
    if (o.type === 'user' && r && typeof r === 'object') {
      if (r.isAsync && r.agentId) inflight.set(r.agentId, { kind: 'agent', t });
      else if (r.backgroundTaskId) inflight.set(r.backgroundTaskId, { kind: 'shell', t });
    }
    const qc = o.type === 'attachment' && o.attachment?.type === 'queued_command' ? o.attachment : null;
    const isHuman = (qc && qc.origin?.kind === 'human') ||
      (o.type === 'user' && !o.isMeta && typeof o.message?.content === 'string' && !o.message.content.includes('<task-notification>') && !o.message.content.startsWith('<command-') && !o.message.content.startsWith('<local-command'));
    const text = qc && typeof qc.prompt === 'string' ? qc.prompt : (o.type === 'user' && typeof o.message?.content === 'string' ? o.message.content : '');
    const done = [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map((m) => m[1]);
    if (done.length) { for (const id of done) inflight.delete(id); ev.push({ t, k: 'wake' }); }
    else if (isHuman) { lastHuman = t; ev.push({ t, k: 'human' }); }
    if (o.type === 'assistant' && o.message?.stop_reason === 'end_turn') {
      const v = [...inflight.values()];
      const agents = v.filter((x) => x.kind === 'agent').length;
      const shells = v.filter((x) => x.kind === 'shell');
      const freshShells = shells.filter((x) => x.t >= lastHuman).length;
      ev.push({ t, k: 'end', cls: agents ? 'agents' : shells.length ? (freshShells ? 'shells-fresh' : 'shells-old-only') : 'idle' });
    }
  }
  for (let i = 0; i < ev.length; i++) {
    if (ev[i].k !== 'end') continue;
    const nxt = ev.slice(i + 1).find((e) => e.k !== 'end');
    const what = nxt ? nxt.k : 'eof';
    bump(ev[i].cls + ' -> ' + what, nxt ? Math.round((nxt.t - ev[i].t) / 1000) : null);
  }
}
const q = (a, p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
for (const [k, a] of Object.entries(out).sort()) {
  const s = a.filter((x) => x !== null).sort((x, y) => x - y);
  console.log(k.padEnd(28), String(a.length).padStart(4), s.length ? `secs p50=${q(s, .5)} p90=${q(s, .9)} max=${s[s.length - 1]}` : '');
}
