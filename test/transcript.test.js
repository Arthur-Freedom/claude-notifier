'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../hook/core');

const realTranscript = path.join(__dirname, 'fixtures', 'probe-transcript.jsonl');

// Builders for transcript lines, shaped like the entries seen in real
// transcripts (README "Evidence"). Only fields the notifier reads matter.
const human = (text, extra = {}) => ({ type: 'user', isSidechain: false, turnOrigin: 'human', origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text }] }, ...extra });
const wake = (taskId) => ({ type: 'user', isSidechain: false, turnOrigin: 'task_notification', promptSource: 'system', origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` } });
const shellLaunch = (id) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: `Command running in background with ID: ${id}` }] }, toolUseResult: { stdout: '', stderr: '', backgroundTaskId: id } });
const agentLaunch = (id) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: id } });
const workflowLaunch = (id) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }, toolUseResult: { status: 'async_launched', taskId: id, taskType: 'local_workflow' } });
const assistant = (text) => ({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });

function writeTranscript(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-transcript-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

test('real transcript: both launches come after the human prompt', () => {
  const s = core.scanTranscript(realTranscript);
  assert.equal(s.foundHumanPrompt, true);
  assert.deepEqual([...s.freshIds].sort(), ['a7f21bd4b062c7660', 'bo4j5yen9']);
  assert.equal(s.aiTitle, 'Background sleep and agent probe');
});

test('only launches after the last human prompt are fresh', () => {
  const file = writeTranscript([
    human('start the dev server'),
    shellLaunch('server'),
    assistant('Server running.'),
    human('now run the tests'),
    shellLaunch('tests'),
    agentLaunch('agent1'),
    assistant('Waiting.'),
  ]);
  const s = core.scanTranscript(file);
  assert.deepEqual([...s.freshIds].sort(), ['agent1', 'tests']);
});

test('background-task wake-ups are not human prompts', () => {
  const file = writeTranscript([
    human('do the thing'),
    shellLaunch('long'),
    assistant('Waiting.'),
    wake('other'),
    assistant('noted'),
  ]);
  assert.deepEqual([...core.scanTranscript(file).freshIds], ['long']);
});

test('workflow launches are collected', () => {
  const file = writeTranscript([human('go'), workflowLaunch('wf1'), assistant('ok')]);
  assert.deepEqual([...core.scanTranscript(file).freshIds], ['wf1']);
});

test('isHumanPrompt follows the origin fields seen in real transcripts', () => {
  assert.equal(core.isHumanPrompt(human('hi')), true);
  assert.equal(core.isHumanPrompt(wake('x')), false);
  assert.equal(core.isHumanPrompt({ type: 'user', turnOrigin: 'scheduled', message: { content: 'tick' } }), false);
  assert.equal(core.isHumanPrompt({ type: 'user', turnOrigin: 'peer', origin: { kind: 'peer' }, message: { content: 'hello from another session' } }), false);
  assert.equal(core.isHumanPrompt({ type: 'user', turnOrigin: 'task_notification', message: { content: 'text' } }), false);
  assert.equal(core.isHumanPrompt({ type: 'user', isMeta: true, message: { content: 'meta' } }), false);
  assert.equal(core.isHumanPrompt({ type: 'user', isSidechain: true, message: { content: 'sub' } }), false);
  // Older entries with no origin fields at all.
  assert.equal(core.isHumanPrompt({ type: 'user', message: { content: [{ type: 'text', text: 'old style' }] } }), true);
  assert.equal(core.isHumanPrompt({ type: 'user', message: { content: '<task-notification>\n<task-id>x</task-id>' } }), false);
  assert.equal(core.isHumanPrompt(shellLaunch('x')), false);
});

test('sidechain launches (inside a subagent) are ignored', () => {
  const file = writeTranscript([human('go'), { ...shellLaunch('sub'), isSidechain: true }, assistant('ok')]);
  assert.deepEqual([...core.scanTranscript(file).freshIds], []);
});

test('a custom title beats the generated one', () => {
  const file = writeTranscript([
    human('go'),
    { type: 'custom-title', customTitle: 'My renamed chat', sessionId: 's' },
    { type: 'ai-title', aiTitle: 'Generated title', sessionId: 's' },
  ]);
  const s = core.scanTranscript(file);
  assert.equal(core.chatTitle(s, 'C:\\x'), 'My renamed chat');
});

test('the newest title wins', () => {
  const file = writeTranscript([
    { type: 'ai-title', aiTitle: 'Old title' },
    human('go'),
    { type: 'ai-title', aiTitle: 'New title' },
  ]);
  assert.equal(core.chatTitle(core.scanTranscript(file)), 'New title');
});

test('title falls back to the last prompt, then the folder name', () => {
  assert.equal(core.chatTitle({ customTitle: null, aiTitle: null, lastPrompt: 'fix   the\nlogin bug' }, 'C:\\a\\b'), 'fix the login bug');
  assert.equal(core.chatTitle({ customTitle: null, aiTitle: null, lastPrompt: null }, 'C:\\work\\my-project'), 'my-project');
  assert.equal(core.chatTitle(null, ''), 'Claude Code');
});

test('long titles are cut to one readable line', () => {
  const t = core.chatTitle({ customTitle: 'x'.repeat(200), aiTitle: null, lastPrompt: null });
  assert.equal(t.length, 80);
  assert.ok(t.endsWith('…'));
});

test('lines split across read chunks are reassembled', () => {
  const big = 'y'.repeat(5000);
  const file = writeTranscript([
    human('earlier'),
    shellLaunch('old'),
    human(`now ${big}`),
    shellLaunch('fresh1'),
    assistant(big),
    agentLaunch('fresh2'),
    { type: 'ai-title', aiTitle: 'Chunked' },
  ]);
  for (const chunkBytes of [7, 64, 333, 4096, 1 << 20]) {
    const s = core.scanTranscript(file, { chunkBytes });
    assert.deepEqual([...s.freshIds].sort(), ['fresh1', 'fresh2'], `chunk ${chunkBytes}`);
    assert.equal(s.aiTitle, 'Chunked', `chunk ${chunkBytes}`);
  }
});

test('the scan stops once it has what it needs (does not read the whole file)', () => {
  const filler = Array.from({ length: 2000 }, (_, i) => assistant(`filler ${i} ${'z'.repeat(400)}`));
  const file = writeTranscript([...filler, human('go'), shellLaunch('b'), { type: 'ai-title', aiTitle: 'T' }]);
  const s = core.scanTranscript(file, { chunkBytes: 4096 });
  assert.ok(s.bytesScanned < fs.statSync(file).size / 10, `scanned ${s.bytesScanned} of ${fs.statSync(file).size}`);
});

test('a half-written last line (Claude Code still appending) is tolerated', () => {
  const file = writeTranscript([human('go'), shellLaunch('b')]);
  fs.appendFileSync(file, '{"type":"assistant","message":{"content":[{"ty');
  assert.deepEqual([...core.scanTranscript(file).freshIds], ['b']);
});

test('Monitor launches ({taskId, timeoutMs, persistent}, no status) are collected', () => {
  const monitor = { type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'Monitor started' }] }, toolUseResult: { taskId: 'blnlycc1b', timeoutMs: 1800000, persistent: false } };
  const file = writeTranscript([human('watch CI'), monitor, assistant('watching')]);
  assert.deepEqual([...core.scanTranscript(file).freshIds], ['blnlycc1b']);
});

test('multi-byte text split across tiny read chunks survives', () => {
  const file = writeTranscript([
    human('早上好 🌅 fix ünïcödé ✓'),
    shellLaunch('b1'),
    { type: 'custom-title', customTitle: 'Café ☕ 日本語 chat' },
    { type: 'ai-title', aiTitle: 'x' },
  ]);
  for (const chunkBytes of [1, 2, 3, 5, 7]) {
    const s = core.scanTranscript(file, { chunkBytes });
    assert.equal(s.foundHumanPrompt, true, `chunk ${chunkBytes}`);
    assert.deepEqual([...s.freshIds], ['b1'], `chunk ${chunkBytes}`);
    assert.equal(s.customTitle, 'Café ☕ 日本語 chat', `chunk ${chunkBytes}`);
  }
});

test('out of time: the scan stops and is not trusted', () => {
  const file = writeTranscript([human('go'), shellLaunch('b')]);
  const s = core.scanTranscript(file, { timeBudgetMs: -1 });
  assert.equal(s.outOfTime, true);
  assert.equal(s.foundHumanPrompt, false);
});

test('a transcript with no human prompt at all is not trusted', () => {
  const file = writeTranscript([wake('x'), shellLaunch('b'), assistant('ok')]);
  const s = core.scanTranscript(file);
  assert.equal(s.foundHumanPrompt, false);
});

test('unknown future prompt origins count as human (ring rather than go quiet)', () => {
  assert.equal(core.isHumanPrompt({ type: 'user', origin: { kind: 'ide-voice' }, message: { content: 'hello' } }), true);
  assert.equal(core.isHumanPrompt({ type: 'user', promptSource: 'system', message: { content: 'automated' } }), false);
  assert.equal(core.isHumanPrompt({ type: 'user', origin: { kind: 'human' }, message: { content: '<task-notification>\n<task-id>x</task-id>' } }), false);
});

test('what started the current turn: found from the Stop payload\'s prompt_id', () => {
  const file = writeTranscript([
    human('research three libraries', { promptId: 'p1' }),
    { ...agentLaunch('a1'), promptId: 'p1' },
    { ...agentLaunch('a2'), promptId: 'p1' },
    human('how is it going?', { promptId: 'p2' }),
    assistant('two agents still running'),
    { ...wake('a1'), promptId: 'p3' },
    // tool results carry their turn's prompt id too; they do not start it
    { ...shellLaunch('b9'), promptId: 'p3' },
    assistant('agent 1 reported'),
  ]);
  assert.equal(core.scanTranscript(file, { promptId: 'p3' }).turnStart, 'wake');
  assert.equal(core.scanTranscript(file, { promptId: 'p2' }).turnStart, 'human');
  assert.equal(core.scanTranscript(file, { promptId: 'nope' }).turnStart, null);
  assert.equal(core.scanTranscript(file).turnStart, null);
});

test('real transcript: each real Stop\'s prompt_id finds what started its turn', () => {
  const stops = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'probe-stop-payloads.json'), 'utf8'));
  const starts = stops.map((p) => core.scanTranscript(realTranscript, { promptId: p.prompt_id }).turnStart);
  assert.deepEqual(starts, ['human', 'wake', 'wake']);
});

// --- Turn starts, from real entry shapes (296 transcripts, Dec 2026) --------
// A turn is classified by its FIRST entry (all entries of a turn share its
// promptId). Later entries can look human without being a request: /model and
// its output, "[Request interrupted by user]", content injected by tools.

const peerMeta = (promptId) => ({ type: 'user', isSidechain: false, isMeta: true, promptId, origin: { kind: 'peer' }, turnOrigin: 'peer', promptSource: 'system', message: { role: 'user', content: 'Another Claude session sent a message: <cross-session-message>…</cross-session-message>' } });
const idleNotice = (promptId) => ({ type: 'user', isSidechain: false, isMeta: true, promptId, turnOrigin: 'system', promptSource: 'system', message: { role: 'user', content: '[Cross-session idle notice] "Other chat" is idle now' } });
const injectedHumanLooking = (promptId) => ({ type: 'user', isSidechain: false, promptId, turnOrigin: 'human', message: { role: 'user', content: '<artifact-content-authored-by-others/> The summary below…' } });
const slashModel = (promptId) => ({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>' } });
const modelStdout = (promptId) => ({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: '<local-command-stdout>Set model to claude-opus</local-command-stdout>' } });
const interrupted = (promptId) => ({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });

test('a message from another session (meta entry) starts a wake-up turn', () => {
  const file = writeTranscript([
    human('research with agents', { promptId: 'p1' }), { ...agentLaunch('a1'), promptId: 'p1' },
    peerMeta('p2'), injectedHumanLooking('p2'), assistant('ok'),
  ]);
  const s = core.scanTranscript(file, { promptId: 'p2' });
  assert.equal(s.turnStart, 'wake');
  assert.deepEqual([...s.freshIds], ['a1'], 'the request boundary is the real prompt p1, not the injected line');
});

test('a cross-session idle notice starts a wake-up turn', () => {
  const file = writeTranscript([human('go', { promptId: 'p1' }), idleNotice('p2'), assistant('noted')]);
  assert.equal(core.scanTranscript(file, { promptId: 'p2' }).turnStart, 'wake');
});

test('human-looking lines inside a wake-up turn do not make it a human turn', () => {
  for (const extra of [injectedHumanLooking, slashModel, modelStdout, interrupted]) {
    const file = writeTranscript([
      human('research with agents', { promptId: 'p1' }), { ...agentLaunch('a1'), promptId: 'p1' },
      { ...wake('a0'), promptId: 'p2' }, extra('p2'), assistant('agent 0 reported'),
    ]);
    const s = core.scanTranscript(file, { promptId: 'p2' });
    assert.equal(s.turnStart, 'wake', extra.name);
    assert.deepEqual([...s.freshIds], ['a1'], `${extra.name}: boundary stays at p1`);
  }
});

test('a pasted image (meta line first) still starts a human turn', () => {
  const file = writeTranscript([
    human('earlier', { promptId: 'p1' }), { ...agentLaunch('old'), promptId: 'p1' },
    { type: 'user', isSidechain: false, isMeta: true, promptId: 'p2', message: { role: 'user', content: [{ type: 'text', text: '[Image: source: C:\\x.png]' }] } },
    human('what is in this picture?', { promptId: 'p2' }), { ...agentLaunch('new'), promptId: 'p2' },
  ]);
  const s = core.scanTranscript(file, { promptId: 'p2' });
  assert.equal(s.turnStart, 'human');
  assert.deepEqual([...s.freshIds], ['new']);
});

test('tool output, /model output and interruptions are never a prompt', () => {
  assert.equal(core.isHumanPrompt(modelStdout('x')), false);
  assert.equal(core.isHumanPrompt(interrupted('x')), false);
  assert.equal(core.isHumanPrompt({ type: 'user', message: { content: '[Request interrupted by user for tool use]' } }), false);
});

test('transcripts without prompt ids (older Claude Code) keep the per-line rule', () => {
  const file = writeTranscript([human('one'), shellLaunch('old'), human('two'), shellLaunch('new')]);
  const s = core.scanTranscript(file, { promptId: 'whatever' });
  assert.deepEqual([...s.freshIds], ['new']);
  assert.equal(s.foundHumanPrompt, true);
  assert.equal(s.turnStart, null);
});
