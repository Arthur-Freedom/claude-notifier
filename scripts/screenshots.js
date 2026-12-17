'use strict';
// Screenshots of Claude Notifier 99.1.0 running in an isolated, headless
// VS Code (code serve-web). Home folder is D:\tmp\cn-shot\home, so nothing
// touches the real ~/.claude. Sounds and OS balloons are off (DRY_RUN).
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

const human = (text) => ({ type: 'user', isSidechain: false, turnOrigin: 'human', origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text }] } });
const agentLaunch = (id) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: id } });
const wake = (id) => ({ type: 'user', isSidechain: false, turnOrigin: 'task_notification', promptSource: 'system', origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });

function transcript(name, lines) {
  const file = path.join(ROOT, 'transcripts', `${name}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function stop(sessionId, file, tasks) {
  const payload = { session_id: sessionId, transcript_path: file, cwd: WORK, hook_event_name: 'Stop', stop_hook_active: false, background_tasks: tasks, session_crons: [] };
  const r = spawnSync(process.execPath, [path.join(HOOK_DIR, 'on-stop.js')], {
    input: JSON.stringify(payload),
    env: { ...process.env, USERPROFILE: HOME, HOME, CLAUDE_NOTIFIER_DRY_RUN: '1' },
    encoding: 'utf8', timeout: 15000,
  });
  if (r.status !== 0) throw new Error(`hook failed: ${r.stderr}`);
}

const agent = (id, d) => ({ id, type: 'subagent', status: 'running', description: d, agent_type: 'general-purpose' });

let browser;
(async () => {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
  await page.goto('http://127.0.0.1:8917/');
  const bar = page.locator('.statusbar-item', { hasText: 'Claude' }).first();
  await bar.waitFor({ timeout: 120000 }).catch(async (e) => { await page.screenshot({ path: path.join(OUT, 'fail.png') }); throw e; });
  // Let activation finish (marker written, hooks installed in the isolated home).
  for (let i = 0; i < 60 && !fs.existsSync(path.join(HOOK_DIR, 'on-stop.js')); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(3000);
  // Clear any start-up toasts.
  await page.keyboard.press('Escape');

  // Chat A: started 3 research agents for this request; one has reported back.
  const fileA = transcript('a', [
    { type: 'ai-title', aiTitle: 'Demo chat A: compare three charting libraries' },
    human('compare three charting libraries with 3 agents'),
    agentLaunch('agent-1'), agentLaunch('agent-2'), agentLaunch('agent-3'),
    wake('agent-1'),
    { type: 'ai-title', aiTitle: 'Demo chat A: compare three charting libraries' },
  ]);
  // Chat B: a plain request with nothing in the background.
  const fileB = transcript('b', [
    { type: 'ai-title', aiTitle: 'Demo chat B: fix the README typo' },
    human('fix the typo in the README'),
    { type: 'ai-title', aiTitle: 'Demo chat B: fix the README typo' },
  ]);

  // 1. Agent 1 of 3 finished in chat A -> the old notifier rang here.
  stop('demo-chat-a-0000', fileA, [agent('agent-2', 'library B'), agent('agent-3', 'library C')]);
  await page.locator('.statusbar-item', { hasText: '1 working' }).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, '1-agent-finished-no-ring.png') });
  await bar.hover();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, '2-tooltip.png') });
  await page.mouse.move(600, 300);

  // 2. Chat B really finished -> it rings, after the 2 s settle time.
  stop('demo-chat-b-0000', fileB, []);
  const toastB = page.locator('.notification-toast', { hasText: 'Demo chat B' }).first();
  await toastB.waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, '3-real-finish-rings.png') });

  // 3. Chat A's last agents report back and it writes its answer -> rings.
  fs.appendFileSync(fileA, [wake('agent-2'), wake('agent-3'), { type: 'ai-title', aiTitle: 'Demo chat A: compare three charting libraries' }].map((l) => JSON.stringify(l)).join('\n') + '\n');
  stop('demo-chat-a-0000', fileA, []);
  await page.locator('.notification-toast', { hasText: 'Demo chat A' }).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, '4-chat-a-done.png') });

  console.log(fs.readFileSync(path.join(HOOK_DIR, 'notifier.log'), 'utf8'));
  await browser.close();
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => browser?.close());
