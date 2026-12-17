// Evidence script (README "Evidence"): replays real Claude Code transcripts
// and scores notification rules against what happened next at every
// main-thread turn end.
//
//   ring, then the chat woke itself  -> false alarm (it was not finished)
//   ring, then the human typed       -> a ring the human could act on
//   quiet, then the chat woke itself -> correctly quiet
//   quiet, then the human typed      -> quiet although the human came back
//                                       (the chat was still waiting on work)
//
// A background task counts as running at a turn end only when the transcript
// proves it: launched before that turn end and reported finished after it.
// Tasks whose end was never recorded (session restarted, killed) would
// otherwise look like they ran for days; the real hook never sees those,
// because Claude Code lists only tasks that are really running.
//
// Usage: node scripts/replay-rules.js <transcript.jsonl | @list.txt> [...]
'use strict';
const fs = require('fs');

const NON_HUMAN = new Set(['task-notification', 'peer', 'scheduled', 'cron', 'system', 'hook', 'wakeup', 'loop']);

/** One transcript's prompts, launches, completions and turn ends, in order. */
function parse(file) {
  const launches = new Map(); // id -> {kind, t}
  const finished = new Map(); // id -> t of first report
  const events = []; // {t, k: 'human'|'wake'|'end', turn?, lastHuman?}
  let lastHuman = 0;
  let turn = 'human';
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l) continue;
    let o;
    try { o = JSON.parse(l); } catch { continue; }
    if (o.isSidechain) continue;
    const t = Date.parse(o.timestamp || '') || 0;
    const r = o.toolUseResult;
    if (o.type === 'user' && r && typeof r === 'object' && !Array.isArray(r)) {
      if (r.isAsync && r.agentId) launches.set(r.agentId, { kind: 'agent', t });
      else if (r.status === 'async_launched' && r.taskId) launches.set(r.taskId, { kind: 'agent', t });
      else if (r.backgroundTaskId) launches.set(r.backgroundTaskId, { kind: 'shell', t });
    }
    const qc = o.type === 'attachment' && o.attachment?.type === 'queued_command' ? o.attachment : null;
    const text = qc && typeof qc.prompt === 'string' ? qc.prompt
      : o.type === 'user' && typeof o.message?.content === 'string' ? o.message.content
        : o.type === 'user' && Array.isArray(o.message?.content) && !o.message.content.some((b) => b?.type === 'tool_result') && !r
          ? o.message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : null;
    if (text !== null && !o.isMeta && !text.startsWith('<command-') && !text.startsWith('<local-command')) {
      const done = [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map((m) => m[1]);
      const kind = (qc ?? o).origin?.kind;
      if (done.length || NON_HUMAN.has(kind) || o.promptSource === 'system') {
        for (const id of done) if (!finished.has(id)) finished.set(id, t);
        turn = 'wake';
        events.push({ t, k: 'wake' });
      } else {
        lastHuman = t;
        turn = 'human';
        events.push({ t, k: 'human' });
      }
    }
    if (o.type === 'assistant' && o.message?.stop_reason === 'end_turn') events.push({ t, k: 'end', turn, lastHuman });
  }
  return { launches, finished, events };
}

/** Turn ends with the background work provably running at each. */
function turnEnds(file) {
  const { launches, finished, events } = parse(file);
  const ends = [];
  events.forEach((e, i) => {
    if (e.k !== 'end') return;
    const running = [...launches].filter(([id, x]) => x.t <= e.t && finished.has(id) && finished.get(id) > e.t).map(([, x]) => x);
    const nxt = events.slice(i + 1).find((x) => x.k !== 'end');
    ends.push({
      turn: e.turn,
      next: nxt ? nxt.k : 'eof',
      agentsFresh: running.filter((x) => x.kind === 'agent' && x.t >= e.lastHuman).length,
      agentsOld: running.filter((x) => x.kind === 'agent' && x.t < e.lastHuman).length,
      shellsFresh: running.filter((x) => x.kind === 'shell' && x.t >= e.lastHuman).length,
      shellsOld: running.filter((x) => x.kind === 'shell' && x.t < e.lastHuman).length,
    });
  });
  const durations = { agent: [], shell: [] };
  for (const [id, x] of launches) if (finished.has(id)) durations[x.kind].push((finished.get(id) - x.t) / 60000);
  return { ends, durations };
}

const RULES = {
  'original (rings every turn end)': () => true,
  '99.1.0 to 99.1.1': (e) => !(e.agentsFresh || e.shellsFresh),
  '99.1.2 (+ who started the turn)': (e) => !(e.agentsFresh || e.shellsFresh || (e.turn === 'wake' && e.agentsOld)),
};

// An argument starting with @ names a file listing transcripts, one per line.
const files = process.argv.slice(2).flatMap((a) => (a.startsWith('@') ? fs.readFileSync(a.slice(1), 'utf8').split(/\r?\n/).filter(Boolean) : [a]));
const all = [];
const durations = { agent: [], shell: [] };
for (const f of files) {
  try {
    const r = turnEnds(f);
    all.push(...r.ends);
    durations.agent.push(...r.durations.agent);
    durations.shell.push(...r.durations.shell);
  } catch (err) {
    console.error(`${f}: ${err.message}`);
  }
}
const scored = all.filter((e) => e.next !== 'eof');
console.log(`${files.length} transcripts, ${all.length} turn ends (${scored.length} followed by a prompt)\n`);
console.log('rule'.padEnd(34), 'false alarms', ' rang, human next', ' quiet, woke next', ' quiet, human next');
for (const [name, rings] of Object.entries(RULES)) {
  const c = { fa: 0, good: 0, quietOk: 0, quietHuman: 0 };
  for (const e of scored) {
    const r = rings(e);
    if (r && e.next === 'wake') c.fa++;
    else if (r) c.good++;
    else if (e.next === 'wake') c.quietOk++;
    else c.quietHuman++;
  }
  console.log(name.padEnd(34), String(c.fa).padStart(12), String(c.good).padStart(18), String(c.quietOk).padStart(18), String(c.quietHuman).padStart(19));
}
const changed = scored.filter((e) => RULES['99.1.0 to 99.1.1'](e) !== RULES['99.1.2 (+ who started the turn)'](e));
const by = (k) => changed.filter((e) => e.next === k).length;
console.log(`\nturn ends where 99.1.2 differs from 99.1.1: ${changed.length} (chat woke itself next: ${by('wake')}, human typed next: ${by('human')})`);
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : '-'; };
for (const k of ['agent', 'shell']) console.log(`${k} run time, minutes: n=${durations[k].length} p50=${q(durations[k], 0.5)} p90=${q(durations[k], 0.9)}`);
