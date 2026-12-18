'use strict';
// Screenshots of Claude Notifier running in an isolated, headless VS Code,
// driven by the real hook with prompt ids like Claude Code's. Nothing touches
// the real ~/.claude, and sounds and OS balloons are off.
//
// Setup used for screenshots/ (2026-12-18):
//   1. With USERPROFILE and HOME set to D:\tmp\cn-shot\home, plus
//      CLAUDE_NOTIFIER_DRY_RUN=1, start:
//        code serve-web --host 127.0.0.1 --port 8917 --without-connection-token
//          --accept-server-license-terms --server-data-dir D:\tmp\cn-shot\server
//          --default-folder D:\tmp\cn-shot\work
//      The server download (~1 GB) lands in the REAL ~/.vscode/cli/serve-web:
//      delete it afterwards.
//   2. Install the vsix with that server's bin/code-server.cmd
//      --install-extension <vsix> --extensions-dir D:\tmp\cn-shot\server\extensions
//   3. node scripts/screenshots.js  (Playwright is loaded from another checkout)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = 'D:/tmp/cn-shot';
const HOME = path.join(ROOT, 'home');
const HOOK_DIR = path.join(HOME, '.claude', 'hooks', 'claude-notifier');
const WORK = 'D:\\tmp\\cn-shot\\work';
const OUT = path.join(ROOT, 'shots');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'transcripts'), { recursive: true });

/** One demo chat: a transcript file plus Stop calls through the real hook. */
function chat(name, title) {
  const file = path.join(ROOT, 'transcripts', `${name}.jsonl`);
  fs.writeFileSync(file, '');
  const add = (o) => fs.appendFileSync(file, `${JSON.stringify(o)}\n`);
  const titled = () => add({ type: 'ai-title', aiTitle: title });
  return {
    youSay(text, promptId) {
      add({ type: 'user', isSidechain: false, promptId, turnOrigin: 'human', origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text }] } });
      titled();
    },
    launchAgents(ids, promptId) {
      for (const id of ids) add({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: id } });
    },
    agentReports(id, promptId) {
      add({ type: 'user', isSidechain: false, promptId, turnOrigin: 'task_notification', promptSource: 'system', origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });
      titled();
    },
    claudeSays(text) {
      add({ type: 'assistant', isSidechain: false, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
    },
    goalVerdict(met) {
      add({ type: 'attachment', isSidechain: false, timestamp: new Date().toISOString(), attachment: { type: 'goal_status', met, condition: 'all tests pass' } });
    },
    startsServer(id, promptId) {
      add({ type: 'user', isSidechain: false, promptId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: `Command running in background with ID: ${id}` }] }, toolUseResult: { stdout: '', stderr: '', backgroundTaskId: id } });
    },
    stop(promptId, runningIds, extraTasks = []) {
      const tasks = runningIds.map((id) => ({ id, type: 'subagent', status: 'running', description: `research ${id}`, agent_type: 'general-purpose' }));
      hook('on-stop.js', { session_id: `demo-${name}`, transcript_path: file, cwd: WORK, hook_event_name: 'Stop', stop_hook_active: false, prompt_id: promptId, background_tasks: [...tasks, ...extraTasks], session_crons: [] });
    },
    stopFailure(error) {
      hook('on-stop-failure.js', { session_id: `demo-${name}`, transcript_path: file, cwd: WORK, hook_event_name: 'StopFailure', error, error_details: '429 Too Many Requests' });
    },
  };
}

/**
 * Run one real hook. Finishes are confirmed after 2 s quiet here (15 s in real use).
 * @param {string} script @param {object} payload
 */
function hook(script, payload) {
  const r = spawnSync(process.execPath, [path.join(HOOK_DIR, script)], {
    input: JSON.stringify(payload),
    env: { ...process.env, USERPROFILE: HOME, HOME, CLAUDE_NOTIFIER_DRY_RUN: '1', CLAUDE_NOTIFIER_CONFIRM_MS: '2000', CLAUDE_NOTIFIER_LONG_CONFIRM_MS: '20000', CLAUDE_NOTIFIER_CONFIRM_POLL_MS: '200' },
    encoding: 'utf8', timeout: 15000,
  });
  if (r.status !== 0) throw new Error(`hook failed: ${r.stderr}`);
}

let browser;
(async () => {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
  await page.goto('http://127.0.0.1:8917/');
  const bar = page.locator('.statusbar-item', { hasText: 'Claude' }).first();
  await bar.waitFor({ timeout: 120000 }).catch(async (e) => { await page.screenshot({ path: path.join(OUT, 'fail.png') }); throw e; });
  for (let i = 0; i < 60 && !fs.existsSync(path.join(HOOK_DIR, 'on-stop.js')); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(3000);
  const shot = async (name) => { await page.waitForTimeout(800); await page.screenshot({ path: path.join(OUT, `${name}.png`) }); };
  const toast = (text) => page.locator('.notification-toast', { hasText: text }).first().waitFor({ timeout: 15000 });
  const clearToasts = async () => {
    await page.keyboard.press('Control+Shift+P');
    await page.keyboard.type('Notifications: Clear All Notifications');
    await page.waitForTimeout(600);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(800);
  };
  const working = (n) => page.locator('.statusbar-item', { hasText: `${n} working` }).first().waitFor({ timeout: 15000 });
  const unhover = async () => { await page.mouse.move(640, 150); await page.keyboard.press('Escape'); await page.waitForTimeout(1500); };
  const idle = () => page.waitForFunction(() => [...document.querySelectorAll('.statusbar-item')].some((e) => /Claude$/.test(e.textContent.trim())), null, { timeout: 15000 });
  await page.keyboard.press('Escape');

  // Scenario 1: agents started for your current message.
  const a = chat('a', 'Demo chat A: compare three charting libraries');
  const b = chat('b', 'Demo chat B: fix the README typo');
  a.youSay('compare three charting libraries with 3 agents', 'a1');
  a.launchAgents(['a-ag1', 'a-ag2', 'a-ag3'], 'a1');
  a.agentReports('a-ag1', 'a2');
  a.stop('a2', ['a-ag2', 'a-ag3']); // agent 1 of 3 reported back
  await working(1);
  await shot('1-agent-finished-no-ring');
  await bar.hover();
  await page.waitForTimeout(1500);
  await shot('2-tooltip');
  await unhover();
  b.youSay('fix the typo in the README', 'b1');
  b.stop('b1', []);
  await toast('Demo chat B');
  await shot('3-real-finish-rings');
  a.agentReports('a-ag2', 'a3');
  a.agentReports('a-ag3', 'a4');
  a.stop('a4', []);
  await toast('Demo chat A');
  await idle();
  await shot('4-chat-a-done');
  await clearToasts();

  // Scenario 2 (the 99.1.2 fix): agents from an EARLIER message report back.
  const c = chat('c', 'Demo chat C: audit the API docs');
  c.youSay('audit the API docs with 3 agents', 'c1');
  c.launchAgents(['c-ag1', 'c-ag2', 'c-ag3'], 'c1');
  c.stop('c1', ['c-ag1', 'c-ag2', 'c-ag3']);
  await working(1);
  c.youSay('how is it going?', 'c2');
  c.stop('c2', ['c-ag1', 'c-ag2', 'c-ag3']); // Claude answered the new message
  await toast('Demo chat C');
  await shot('5-new-message-answered');
  await clearToasts();
  c.agentReports('c-ag1', 'c3');
  c.stop('c3', ['c-ag2', 'c-ag3']); // agent 1 of 3 reported back: 99.1.1 rang here
  await working(1);
  await page.waitForTimeout(3500); // longer than the 2 s settle time: no toast may appear
  await bar.hover();
  await page.waitForTimeout(1500);
  await shot('6-earlier-agent-reported-no-ring');
  await unhover();
  c.agentReports('c-ag2', 'c4');
  c.stop('c4', ['c-ag3']);
  c.agentReports('c-ag3', 'c5');
  c.stop('c5', []);
  await toast('Demo chat C');
  await idle();
  await shot('7-chat-c-done');

  await clearToasts();

  // Scenario 3 (99.2.0): the turn ended on an API error (StopFailure, not Stop).
  const d = chat('d', 'Demo chat D: migrate the database');
  d.youSay('migrate the database to the new schema', 'd1');
  d.stopFailure('rate_limit');
  await toast('Demo chat D');
  await shot('8-stopped-on-rate-limit');
  await clearToasts();

  // Scenario 4 (99.2.0): /goal. A "not met" verdict means Claude goes on: no ring.
  const e = chat('e', 'Demo chat E: make all tests pass');
  e.youSay('<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>all tests pass</command-args>', 'e1');
  e.claudeSays('Fixed 3 of 5 failing tests.');
  e.stop('e1', []);
  await page.waitForTimeout(1500);
  e.goalVerdict(false); // the evaluator, ~6 s later in real use
  e.claudeSays('Continuing with the last 2 tests.');
  await page.waitForTimeout(4500); // past the 2 s confirm wait: no toast may appear
  await shot('9-goal-not-met-no-ring');
  e.claudeSays('All 5 tests pass now.');
  e.stop('e1', []);
  await page.waitForTimeout(1000);
  e.goalVerdict(true);
  await toast('Demo chat E');
  await shot('10-goal-met-rings');
  await clearToasts();

  // Scenario 5 (99.2.0): a dev server started for this request never ends by itself.
  const g = chat('g', 'Demo chat G: start the dev server');
  g.youSay('start the dev server and tell me the URL', 'g1');
  g.startsServer('srv1', 'g1');
  g.claudeSays('The dev server runs at http://localhost:5173');
  g.stop('g1', [], [{ id: 'srv1', type: 'shell', status: 'running', description: 'Start the Vite dev server', command: 'npm run dev' }]);
  await toast('Demo chat G');
  await idle();
  await shot('11-dev-server-left-running-rings');

  const toastsNow = await page.locator('.notification-toast').count();
  console.log(`toasts on screen at the end: ${toastsNow}`);
  console.log(fs.readFileSync(path.join(HOOK_DIR, 'notifier.log'), 'utf8'));
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => browser?.close());
