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

/** Temp folders made by this file, removed when it is done. */
const tempDirs = [];
test.after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

function writeTranscript(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-transcript-'));
  tempDirs.push(dir);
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
  const s = core.scanTranscript(file, { chunkBytes: 4096, goalMaxBytes: 0 });
  assert.ok(s.bytesScanned < fs.statSync(file).size / 10, `scanned ${s.bytesScanned} of ${fs.statSync(file).size}`);
  // the /goal lookback adds a bounded amount, never the whole file
  const withGoal = core.scanTranscript(file, { chunkBytes: 4096 });
  assert.ok(withGoal.bytesScanned <= (256 << 10) + 4096, `scanned ${withGoal.bytesScanned}`);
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
// Injected text carries its own turn's turnOrigin: in 857 real turns
// (Dec 2026) every user entry of a turn had the same turnOrigin, and all 101
// injected lines matched their turn. (An earlier version of this fixture
// said 'human' inside another session's turn, which never happens.)
const injectedHumanLooking = (promptId, turnOrigin = 'task_notification') => ({ type: 'user', isSidechain: false, promptId, turnOrigin, message: { role: 'user', content: '<artifact-content-authored-by-others/> The summary below…' } });
const slashModel = (promptId) => ({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>' } });
const modelStdout = (promptId) => ({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: '<local-command-stdout>Set model to claude-opus</local-command-stdout>' } });
const interrupted = (promptId) => ({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });

test('a message from another session (meta entry) starts a wake-up turn', () => {
  const file = writeTranscript([
    human('research with agents', { promptId: 'p1' }), { ...agentLaunch('a1'), promptId: 'p1' },
    peerMeta('p2'), injectedHumanLooking('p2', 'peer'), assistant('ok'),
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

// --- Audit 2026-12-18 --------------------------------------------------------

// Real SendMessage result when a finished agent is revived (2.1.351).
const revive = (id) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: `Resuming agent ${id.slice(0, 7)}` }] }, toolUseResult: { success: true, message: `Resuming agent ${id.slice(0, 7)}`, resumedAgentId: id, revivedAgentId: id, pin: { id, name: id, ref: 'ef59f6' } } });

test('an agent revived with SendMessage works for the request that revived it', () => {
  const file = writeTranscript([
    human('research it', { promptId: 'p1' }), { ...agentLaunch('a1'), promptId: 'p1' }, assistant('waiting'),
    human('now dig deeper into part 2', { promptId: 'p2' }), { ...revive('a1'), promptId: 'p2' }, assistant('asked agent 1 to continue'),
  ]);
  const scan = core.scanTranscript(file, { promptId: 'p2' });
  assert.deepEqual([...scan.freshIds], ['a1']);
  const d = core.decideStop({ background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] }, scan);
  assert.equal(d.verdict, 'working', 'was "finished (1 agent from an earlier request still running)"');
});

test('the turn\'s own turnOrigin says who started it, even when its first entry says nothing', () => {
  // A meta companion line with no origin opens the turn; the wake-up text
  // itself is not visible; the turn's tool results carry turnOrigin.
  const companion = { type: 'user', isSidechain: false, isMeta: true, promptId: 'p2', message: { role: 'user', content: '<tools-used-before-summary>Bash</tools-used-before-summary>' } };
  const file = writeTranscript([
    human('go', { promptId: 'p1' }), { ...agentLaunch('a1'), promptId: 'p1' },
    companion, { ...shellLaunch('s2'), promptId: 'p2', turnOrigin: 'task_notification' }, assistant('noted'),
  ]);
  assert.equal(core.scanTranscript(file, { promptId: 'p2' }).turnStart, 'wake');
  const humanTurn = writeTranscript([
    human('go', { promptId: 'p1' }),
    { ...companion, promptId: 'p2' }, { ...shellLaunch('s2'), promptId: 'p2', turnOrigin: 'human' }, assistant('done'),
  ]);
  assert.equal(core.scanTranscript(humanTurn, { promptId: 'p2' }).turnStart, 'human');
});

test('origin kinds from Claude Code 2.1.351 that are not a person start wake-up turns', () => {
  for (const kind of ['coordinator', 'plugin', 'observer', 'observer-activity', 'auto-continuation']) {
    const entry = { type: 'user', isSidechain: false, promptId: 'p2', origin: { kind }, message: { role: 'user', content: 'automated input' } };
    assert.equal(core.promptKind(entry), 'wake', kind);
  }
  const loopWakeup = { type: 'user', isSidechain: false, isMeta: true, promptId: 'p2', wakeupSource: 'loop_wakeup', message: { role: 'user', content: 'check the deploy' } };
  assert.equal(core.promptKind(loopWakeup), 'wake');
  // People talking to the chat through other channels still count as the user.
  for (const kind of ['voice-call', 'channel', 'slack-ping']) {
    const entry = { type: 'user', isSidechain: false, promptId: 'p2', origin: { kind }, message: { role: 'user', content: 'hello' } };
    assert.equal(core.promptKind(entry), 'human', kind);
  }
});

// --- /goal (a session-scoped Stop hook that may make Claude go on) ----------
// Real shape (Dec 2026): {type:'attachment', attachment:{type:'goal_status',
// met, sentinel?, condition, reason?, failed?}} after each judged Stop.

const goalStatus = (met, extra = {}) => ({ type: 'attachment', isSidechain: false, timestamp: new Date().toISOString(), attachment: { type: 'goal_status', met, condition: 'finish the task', ...extra } });

const goalCommand = (args, promptId) => human(`<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>${args}</command-args>`, { promptId });

test('the /goal state comes from its latest entry: set, judged, met, impossible or cleared', () => {
  const state = (entries) => core.scanTranscript(writeTranscript(entries), { promptId: 'p1' }).goal?.state ?? null;
  assert.equal(state([goalCommand('finish the task', 'p1'), assistant('working on it')]), 'pending', 'just set, not judged yet');
  assert.equal(state([goalCommand('finish the task', 'p1'), goalStatus(false, { sentinel: true }), assistant('more'), goalStatus(false), assistant('more')]), 'pending');
  assert.equal(state([goalCommand('finish the task', 'p1'), goalStatus(false), assistant('done'), goalStatus(true)]), 'met');
  assert.equal(state([goalCommand('x', 'p0'), goalStatus(false), goalStatus(false, { failed: true, reason: 'cannot be done' })]), 'failed');
  for (const word of ['clear', 'stop', 'off', 'reset', 'none', 'cancel', 'CLEAR']) {
    assert.equal(state([goalCommand('x', 'p0'), goalStatus(false), goalCommand(word, 'p1')]), 'cleared', word);
  }
  // "/goal" alone only shows the status: the earlier state stands.
  assert.equal(state([goalCommand('x', 'p0'), goalStatus(false), human('<command-name>/goal</command-name>\n<command-args></command-args>', { promptId: 'p1' })]), 'pending');
  assert.equal(state([human('hello', { promptId: 'p1' }), assistant('hi')]), null);
  // Text that only talks about the command is not the command.
  assert.equal(state([human('p', { promptId: 'p1' }), assistant('run <command-name>/goal</command-name> <command-args>finish</command-args> yourself')]), null);
});

test('the goal look-back counts lines read, not whole chunks (a goal 71 KB back was missed)', () => {
  // Seen in the replay: the turn's prompt sits near the end of a 1 MB chunk,
  // the goal's last status 71 KB further back. Counting the chunk up front
  // spent the 256 KB look-back before any of it was read.
  const older = Array.from({ length: 2600 }, (_, i) => ({ ...assistant(`older ${i} ${'o'.repeat(400)}`), promptId: 'p0' }));
  const between = Array.from({ length: 170 }, (_, i) => ({ ...assistant(`work ${i} ${'w'.repeat(400)}`), promptId: 'p0' }));
  const file = writeTranscript([
    human('start', { promptId: 'p0' }), ...older, goalCommand('finish the task', 'p0'), ...between, human('a note on the way', { promptId: 'p0' }),
    human('go on', { promptId: 'p1' }), assistant('done'), { type: 'custom-title', customTitle: 'CLAUDE-TEST-DELETE-ME' },
  ]);
  assert.ok(fs.statSync(file).size > 1 << 20, 'more than one chunk');
  const s = core.scanTranscript(file, { promptId: 'p1' });
  assert.equal(s.foundHumanPrompt, true);
  assert.equal(s.goal?.state, 'pending');
  assert.ok(s.bytesVisited < 256 << 10, `read ${s.bytesVisited} bytes of lines`);
});

test('whether the previous Stop recorded a summary of its hooks (then the confirmation waits for this Stop\'s)', () => {
  const summary = (isSidechain) => ({ type: 'system', subtype: 'stop_hook_summary', isSidechain, hookCount: 1, hookInfos: [], timestamp: new Date().toISOString() });
  const seen = (entries) => core.scanTranscript(writeTranscript(entries), { promptId: 'p1' }).sawStopSummary;
  assert.equal(seen([human('a', { promptId: 'p0' }), assistant('x'), summary(false), human('b', { promptId: 'p1' }), assistant('y')]), true);
  assert.equal(seen([human('a', { promptId: 'p0' }), assistant('x'), human('b', { promptId: 'p1' }), assistant('y')]), false, 'no summaries recorded');
  assert.equal(seen([human('b', { promptId: 'p1' }), summary(true), assistant('y')]), false, 'a subagent\'s does not count');
  // Older Claude Desktop wrote one only now and then: one from before the
  // previous Stop says nothing about this one.
  assert.equal(seen([human('a', { promptId: 'p0' }), assistant('x'), summary(false), human('b', { promptId: 'p1' }), assistant('y'),
    human('c', { promptId: 'p2' }), assistant('z')]), false, 'the previous Stop recorded none');
  // A reply written as several lines (thinking, then text) is one Stop.
  const reply = (id, text) => ({ ...assistant(text), message: { ...assistant(text).message, id } });
  assert.equal(seen([human('a', { promptId: 'p0' }), assistant('x'), summary(false), human('b', { promptId: 'p1' }), reply('m1', 'thinking'), reply('m1', 'y')]), true);
});

// --- The turn's tail: a report queued as the turn ended ---------------------
// Real shapes (Dec 2026): {type:'queue-operation', operation:'enqueue'|'dequeue'|'remove',
// content?, reason?} and {type:'attachment', attachment:{type:'queued_command', prompt}}.

const report = (id, status = 'completed') => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n${status ? `<status>${status}</status>\n` : '<event>line</event>\n'}</task-notification>`;
const enqueue = (content) => ({ type: 'queue-operation', operation: 'enqueue', content, timestamp: new Date().toISOString() });
const removed = (content) => ({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content, timestamp: new Date().toISOString() });
const toolResult = { type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }, toolUseResult: { stdout: 'ok' } };

test('a report queued after the turn\'s last user entry, not taken in, will start the next turn', () => {
  const queued = (entries) => core.scanTranscript(writeTranscript([human('go', { promptId: 'p1' }), ...entries]), { promptId: 'p1' }).queuedWake;
  assert.equal(queued([toolResult, enqueue(report('b1')), assistant('done')]), true, 'queued while the reply streamed');
  assert.equal(queued([toolResult, enqueue(report('m1', '')), assistant('done')]), true, 'a monitor event wakes the chat too');
  assert.equal(queued([toolResult, enqueue(report('b1')), removed(report('b1')), assistant('done')]), false, 'taken in mid-turn');
  assert.equal(queued([toolResult, enqueue(report('b1')), { type: 'attachment', isSidechain: false, attachment: { type: 'queued_command', prompt: report('b1') } }, assistant('done')]), false, 'delivered as a queued command');
  assert.equal(queued([enqueue(report('b1')), toolResult, assistant('done')]), false, 'queued before the last tool result: already taken in');
  assert.equal(queued([toolResult, enqueue('a message the user typed'), assistant('done')]), false, 'only background reports count');
  assert.equal(queued([toolResult, enqueue(report('b2')), removed(report('b1')), assistant('done')]), true, 'another task\'s removal does not count');
});

test('a running agent messaged with SendMessage works for this request', () => {
  // Real result shape (2.1.351) when the agent is still running.
  const messaged = (id) => ({ type: 'user', isSidechain: false, promptId: 'p2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'Message queued' }] }, toolUseResult: { success: true, message: 'Message queued for delivery', queuedForAgent: true, pin: { id, name: id, ref: '1cc6b4' } } });
  const file = writeTranscript([
    human('research it', { promptId: 'p1' }), { ...agentLaunch('a1'), promptId: 'p1' }, assistant('waiting'),
    human('tell the agent to also check licences', { promptId: 'p2' }), messaged('a1'), assistant('asked it'),
  ]);
  const scan = core.scanTranscript(file, { promptId: 'p2' });
  assert.deepEqual([...scan.freshIds], ['a1']);
  const d = core.decideStop({ background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] }, scan);
  assert.equal(d.verdict, 'working', 'was "finished (1 agent from an earlier request still running)"');
});

test('permission and question hooks read only enough for the title (Claude Code waits for them)', () => {
  // Hours of agent reports since the user's last message: the Stop hook must
  // read back to that message; permission and question hooks need not.
  const pad = 'x'.repeat(1000);
  const filler = Array.from({ length: 3000 }, (_, i) => ({ ...wake(`t${i}`), promptId: `w${i}`, pad }));
  const file = writeTranscript([human('old request', { promptId: 'p0' }), ...filler, { type: 'ai-title', aiTitle: 'CLAUDE-TEST-DELETE-ME title' }]);
  const size = fs.statSync(file).size;
  assert.ok(size > 3 << 20, `fixture is ${size} bytes`);
  const p = core.pathsFor(path.join(path.dirname(file), 'hooks', 'claude-notifier'));
  for (const hook of ['permission', 'question']) {
    const { scan, event } = core.buildEvent(hook, { session_id: 'CLAUDE-TEST-DELETE-ME', transcript_path: file, cwd: 'C:\\proj', tool_name: 'AskUserQuestion' }, p);
    assert.equal(event.title, 'CLAUDE-TEST-DELETE-ME title', hook);
    assert.ok(scan.bytesScanned <= 256 << 10, `${hook}: scanned ${scan.bytesScanned} of ${size}`);
  }
});
