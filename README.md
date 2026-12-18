# Claude Notifier (fork 99.x)

Plays a sound and shows a notification when a **Claude Code chat has really finished**,
needs permission, or asks a question. It names the chat, and **Open chat** jumps straight to it.

Fork of [ashmitb95/claude-notifier](https://github.com/ashmitb95/claude-notifier) 2.2.0 (GPL-3.0),
installed locally as `SingularityInc.claude-notifier` 99.x so the marketplace never overwrites it.

## The problem this fork fixes

Claude Code fires its `Stop` hook at the end of **every** main-agent turn. When a chat runs
background agents or shells, the main agent ends a turn while that work is still running
("waiting for the agents"). It ends another turn every time one of them reports back. The
original notifier rang **"Claude has finished the task."** with the tada (trumpet) sound on
each of them. For a chat with 4 agents that is 5 alarms, and only the last one is true. The
popup did not say which chat, so you had to open every chat to find out that nothing had
finished.

## What happens now

| Situation when a chat's turn ends | Original | Now |
|---|---|---|
| A background agent / workflow is still running | 🎺 "finished" | nothing; status bar shows `Claude · 1 working` |
| One of several agents reported back (the chat woke itself), others still running, even agents from an earlier message | 🎺 "finished" | nothing |
| You asked something new while agents from an earlier message run, and Claude answered | 🎺 | 🎺 **Claude finished: \<chat name\>** (2 background agents from earlier still running) |
| A background shell or monitor **started for your current request** is still running (tests, builds) | 🎺 "finished" | nothing |
| Only shells left over from an **earlier** request are running, or a dev server / watcher that never ends by itself | 🎺 | 🎺 **Claude finished: \<chat name\>** |
| The chat goes on within 15 s: a report queued as the turn ended, `/goal` not met yet, an automatic retry | 🎺 "finished" | nothing |
| `/goal` met, or judged impossible | 🎺 (and at every turn before) | 🎺 **Claude finished: \<chat name\>** |
| The turn ended on an API error (rate limit, server error, signed out) | nothing | 🎺 **Claude stopped: \<chat name\>** (rate limit) |
| Nothing is running | 🎺 | 🎺 **Claude finished: \<chat name\>** · **Open chat** |
| Needs permission / asks a question | sound | sound + **\<chat name\>** · **Open chat**, at once |

- **Chat name** = your own name for the chat (`/rename`), else the title VS Code shows in its
  chat list, else the start of your last message, else the project folder.
- **A finish rings 15 s after the chat goes quiet**, not at the instant the turn ends. If
  you answer within those 15 s, you were at the chat anyway.
- **Open chat** runs Claude Code's own `claude-vscode.editor.open <session>`. If the chat is
  already open, it is brought to the front; no duplicate tab is created. Your choice of where
  chats open (editor or panel) is kept.
- **One window speaks.** With several VS Code windows open, only the window whose workspace
  holds the chat shows it (before, every window rang). The chat's launch folder decides, so
  a Bash `cd` elsewhere does not move it. If that window closes before showing it, another
  window takes it.
- **Per chat.** One chat still working never swallows another chat's "finished". Two chats
  finishing together both notify (the old global debounce kept only one).
- **Which chat in Claude Code's own list?** Turn on Claude Code's setting `claudeCode.newLook`
  (user settings, then reload). Its session list then shows a dot per chat: working, needs
  input, or finished and not opened yet. The notifier cannot draw in that list itself.

## How it decides (single source of truth: `hook/core.js` → `decideStop`)

Since Claude Code ~2.1.145 the `Stop` hook input carries `background_tasks`, the work still in
flight. The docs describe this field as the way "to distinguish 'session is done' from 'session
is paused waiting for background work'". A task counts as running unless its status is
terminal (`completed`, `failed`, `killed`, …).

"For your current request" means launched after your last typed message. The hook reads this
from the transcript, walking it backwards to your last prompt. Background-task wake-ups,
scheduled prompts and messages from other sessions do not count as prompts. It collects the
ids of background work launched since then, including Bash `run_in_background`, async
agents, workflows and Monitor.

**Who started the turn** comes from the `Stop` input's `prompt_id`. Every transcript entry
carries the id of its turn, and the turn's **first** entry shows whether you typed it or the
chat woke itself (a background task reporting back, another session, a schedule, a
cross-session notice). Later entries of a turn can look typed without being a request:
`/model` and its output, "[Request interrupted by user]", text injected by tools. So only the
first entry counts, and "your last message" is the start of the last turn you started. On 800
real turns, cut where their `Stop` fires, the scan names the starter right 793 times, says
"unknown" 7 times, and is never wrong. Transcripts from older Claude Code without prompt ids
fall back to judging each prompt line on its own.

1. A running **agent-like** task means **still working**. That covers anything that is not a
   shell or monitor: `subagent`, `workflow`, `teammate`, `cloud session`, `MCP task`, or
   a type added later. It will wake the chat when it ends. One exception: in a turn **you**
   started, an agent the transcript proves comes from an earlier request does not hold back
   the notification. Claude has answered your new message, and a hung agent cannot mute your
   questions for good. In a turn the chat started itself, every running agent holds it back.
2. A running **shell or monitor** launched for your current request means **still working**,
   unless it never ends by itself: a dev server (`npm run dev`, `vite`, `uvicorn`, …), a
   watcher (`tail -f`, `while true`, "every 30 s"), or a description like "Start the
   server". Those are left running and do not hold the finish back. Finite look-alikes
   ("wait for the server", "… until …", "… then …") still hold. Monitors always hold.
3. Otherwise the chat is **finished**. Agents from an earlier request are named in the
   message, since they will wake the chat again.

Agents you message with SendMessage (revived, or still running) count as launched for the
request that messaged them. Claude Code's own housekeeping tasks (memory consolidation,
auto-mode scan) are ignored.

**Then the finish is confirmed.** Claude Code waits for the `Stop` hook, so the hook starts a
small hidden process (`hook/confirm.js`) and returns. That process reads what the
transcript gains after the `Stop`:
- a new user or assistant entry (the chat went on) drops the ring;
- a `/goal` verdict of "not met" drops it (Claude goes on);
- a "met" or "impossible" verdict rings at once;
- 15 s with nothing decisive rings.

It waits longer when something is known to be coming:
- **the chat's Stop hooks are still running** (up to 30 s). Claude Code writes a summary line
  once every Stop hook has run, and a `/goal` verdict always comes before it (1,128 December
  Stops, no exception). Waiting for this Stop's summary catches a goal check however long ago
  the goal was set. It waits only if the chat's previous Stop recorded one: older Claude
  Desktop (2.1.128 to 2.1.260) wrote it only now and then.
- up to 60 s: an active `/goal` that will be judged (`/goal` is judged only when no background work
  runs; verdicts land 2 to 21 s after the turn, median 6). If the Stop hooks finish without
  a verdict, the goal was not checked at this Stop, and the usual 15 s apply;
- up to 60 s: a background report queued after the turn's last tool result and not yet
  taken in.

Claude Code writes housekeeping after every `Stop` (queue operations, titles, attachments);
none of it cancels a ring. The hook summary only ends the wait for the Stop hooks.

A turn that ends on an **API error** runs Claude Code's `StopFailure` hook instead of
`Stop`. It is confirmed the same way and rings **Claude stopped**, naming the error. While
the same error repeats (every agent reporting back during a rate limit), it rings once.

Unknowns lean towards notifying, so the fix can never make a chat go quiet:
- **Older Claude Code** (no `background_tasks`): finished, as in the original.
- **Unreadable transcript, last prompt not found, or the 1.5 s scan budget runs out:** shells
  count as leftovers. Agents still hold back.
- **Prompt origins never seen before:** count as human.
- **Who started the turn is unknown:** as if you had (older agents only add a note).
- **Task statuses never seen before:** count as running.
- **A Stop that a blocking Stop hook continued** (`stop_hook_active`) is judged like any
  other. The confirmation drops it if Claude goes on again.
- **A `/goal` verdict that never comes:** rings after 60 s. **Stop hooks that never
  finish:** after 30 s.
- **No `confirm.js`** (hooks copied by an older version): rings at once.
- Scheduled crons (`/loop`) hold nothing back.

Known limits:
- **Answers while older work runs ring, by design.** You asked something new while earlier
  agents or shells run, and Claude answered. That rings, then the older work may wake the
  chat minutes later. Suppressing these lost more needed rings than it saved.
- **A message you type while a background report is being handled** belongs to that
  wake-up turn, so agents from earlier still hold the ring back for it.
- **Agent teams are untested.** An idle teammate may be listed as running for the life of the
  team, which would keep wake-up turns "working".
- **After Esc,** the status bar may count the chat as working until its next turn ends (Esc
  runs no `Stop` hook) or its Claude process exits.
- **Your edits to the notifier's own settings.json entries** are put back within a minute.

## Evidence

- **Real payloads.** An isolated headless run of Claude Code 2.1.351 (the build bundled with the
  VS Code extension) launched one background shell and one agent. The `Stop` hook fired three
  times: `[shell, subagent]` → `[shell]` → `[]`. The original rang three times; this rings once.
  Those payloads and that transcript are the fixtures in `test/fixtures/`.
- **Real history.** `scripts/replay-rules.js` replays real transcripts and scores each rule at
  every main-thread turn end against what came next. A background task counts as running at a
  turn end only if the transcript shows it launched before and reported back after. Tasks
  whose end was never recorded would otherwise look like they ran for days. The owner's
  296 transcripts from December 2026 have 6,011 turn ends, 5,492 of them followed by a prompt:

  | Rule | Rang, then the chat woke itself (false) | Rang, then you typed | Quiet, then you typed |
  |---|---|---|---|
  | original: ring at every turn end | 1,430 | 4,062 | 0 |
  | 99.1.0 to 99.1.1: work started for your current message holds it back | 366 | 3,731 | 331 |
  | 99.1.2: also, a turn the chat started itself waits for every agent | **319** | 3,731 | 331 |

  The 99.1.2 change alters 47 turn ends. In all 47 the chat woke itself next, never you. It
  was found live: a chat's agents from an earlier message reported back one by one, and each
  report rang. Most of the remaining 319 are answers to a message you had just typed while
  older work ran, loop ticks, and monitor events. In the 331 quiet cases you typed while the
  chat was still waiting on work it had started for you.

  Agents ran a median of 12 minutes (p90 41) and background shells 5 minutes (p90 25), so a
  "wait N seconds" timer cannot work.
- **The confirmation, replayed.** 3,898 real `Stop`s in the 326 transcripts modified in
  December 2026, each cut where its `Stop` fired. The real `core.js` decides, and the real
  judge reads what each transcript gained afterwards, at the lines' own timestamps:

  | Version | Rang, then the chat woke itself (false) | Rang, then you typed | Not rung, though you typed next |
  |---|---|---|---|
  | 99.1.3 | 196 (December-dated: 65) | 2,181 | 0 |
  | 99.2.0 with no wait | 316 | 2,199 | 0 |
  | 99.2.0 | **109** (December-dated: **28**) | 1,939 | 255 |

  All 255 are you typing or running a command within the wait: you were at the chat. 6 of
  them are messages from another Claude Desktop session that the labels count as typing.
  Judging every `stop_hook_active` Stop is safe only with the wait ("no wait": 120 more false
  rings than 99.1.3, 118 of them `/goal` continuations). A ring comes a median 17.6 s after the turn's last reply
  (2.6 s before). In Claude Desktop 2.1.128 to 2.1.260, which skipped some Stop summaries, 145
  rings come at 30 s; in later versions, 2 rings came after 15 s.

## Files

```
hook/core.js           decision, transcript scan, confirmation, event + log writing, terminal fallback
hook/on-*.js           Claude Code hook entry points (Stop, StopFailure, PermissionRequest, PreToolUse:AskUserQuestion)
hook/confirm.js        the hidden process that confirms a finish before it rings
src/extension.js       VS Code: watches events, shows notifications, status bar, commands
src/router.js          pure: which window speaks, per-chat state, message wording
src/claim.js           one window alone takes an event file (exclusive lock file)
src/install.js         copies hooks, registers them in ~/.claude/settings.json, legacy forwarders
src/uninstall.js       vscode:uninstall: removes hooks and files
test/                  node:test suites (161 tests), incl. real-payload fixtures
scripts/package.mjs    tests, then build the .vsix (`--install` installs it)
scripts/replay-rules.js        the evidence replay above
scripts/validate-turn-starts.js  turn-start check on real transcripts (the 793 / 800 above)
scripts/screenshots.js         screenshots in a headless, isolated VS Code (setup in its header)
```

At runtime (all under `~/.claude/hooks/`):

```
claude-notifier/core.js, on-*.js, confirm.js   copied from the extension on every start (only if
                                   changed, and never older over newer: see the `version` file)
claude-notifier/events/            one JSON file per hook call, consumed by the owning window
claude-notifier/active.d/<pid>     one marker per VS Code window (folders + 60 s heartbeat)
claude-notifier/config.json        levels/sounds synced from VS Code settings (terminal fallback)
claude-notifier/notifier.log       every hook decision, one JSON line (rotates at 512 KB)
claude-notifier/muted              present = muted
claude-notifier-on-*.ps1           forwarders at the OLD hook paths (see Upgrading)
```

## Checking what it did

- Command **Claude Notifier: Show Hook Log** opens `notifier.log`. Each line shows the chat, the
  verdict, why, and what was done (`sent to extension`, `held back`, `terminal fallback`, …).
  A finish is logged twice: `"hook":"stop"` with `confirming: …`, then `"hook":"confirm"` with
  `kind` `finished` (rang, after `waitedMs`) or `skip` (the chat went on).
- Output channel **Claude Notifier** shows what each window received and showed.
- Command **Claude Notifier: Test Notification** fires a sample "finished".

## Hook registration

`~/.claude/settings.json` gets exactly four entries, written only when they are wrong. The
write is atomic, and the original file is backed up once as `settings.json.claude-notifier-backup`:

```json
"Stop":              [{ "hooks": [{ "type": "command", "command": "node \"C:/Users/<you>/.claude/hooks/claude-notifier/on-stop.js\"", "timeout": 15 }] }],
"StopFailure":       [{ "hooks": [{ "type": "command", "command": "node \".../on-stop-failure.js\"", "timeout": 15 }] }],
"PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node \".../on-permission.js\"", "timeout": 15 }] }],
"PreToolUse":        [{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "node \".../on-question.js\"", "timeout": 15 }] }]
```

Hooks run under **Node** (one tested implementation, about 60 ms) instead of three PowerShell
copies (about 500 ms each just to start). Claude Code picks up changes to these entries in
running chats; no restart is needed. Unlike the original, closing VS Code **does not**
remove the hooks. When no window is running, the hook plays the sound itself (terminal use).

## Upgrading from the original (what happens to chats already running)

The original's three `.ps1` hook files are replaced by **forwarders** to the Node hooks, so a
chat that still runs the old command gets the new behaviour at once. While an old (≤ 99.0.0)
extension window is still running, the hook tells it only about real finishes, using its old
signal file, and plays question and permission sounds itself (that window shows only a toast).
Reload each VS Code window when convenient. That activates the chat names, **Open chat**,
per-chat handling and the status bar. A reload ends every chat running in that window.

The old extension's shutdown removes every notifier hook from settings.json and deletes the
hook files, unless another live process is listed in its marker folder
(`~/.claude/hooks/claude-notifier-active.d`). So while an old window runs, the hook lists
VS Code's main process there as `<pid>.keep`, and the old shutdown skips its teardown. The
new extension removes that folder once no old window is left. Every running window also
re-checks every minute and restores anything taken away, logging the restore.

`settings.json` safety:
- The file is re-read just before it is replaced. If Claude Code or you changed it
  meanwhile, the update is redone from the new content.
- A symlinked file is followed.
- It is never half-written; there is no in-place fallback.
- A file that is not a JSON object is left untouched, with a warning.
- Only these exact hook scripts are ever touched: `.claude/hooks/claude-notifier/on-*.js`
  and the old `.claude/hooks/claude-notifier-on-*.ps1`.

## Develop

```sh
npm test                          # 161 tests (spawns real hook processes; no sounds: dry run)
node scripts/package.mjs --install  # tests, build claude-notifier-<version>.vsix, install into VS Code
```

Every change: bump `version` in package.json and add a CHANGELOG entry.
