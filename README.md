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
| A background shell or monitor **started for your current request** is still running (tests, builds) | 🎺 "finished" | nothing |
| Only shells left over from an **earlier** request are running (dev server, long job) | 🎺 | 🎺 **Claude finished: \<chat name\>** (1 background shell from earlier still running) |
| Nothing is running | 🎺 | 🎺 **Claude finished: \<chat name\>** · **Open chat** |
| Needs permission / asks a question | sound | sound + **\<chat name\>** · **Open chat** |

- **Chat name** = your own name for the chat (`/rename`), else the title VS Code shows in its
  chat list, else the start of your last message, else the project folder.
- **Open chat** runs Claude Code's own `claude-vscode.editor.open <session>`. If the chat is
  already open, it is brought to the front; no duplicate tab is created.
- **One window speaks.** With several VS Code windows open, only the window whose workspace
  holds the chat shows it (before, every window rang).
- **Per chat.** One chat still working never swallows another chat's "finished". Two chats
  finishing together both notify (the old global debounce kept only one).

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

1. A running **agent-like** task means **still working**. That covers anything that is not a
   shell or monitor: `subagent`, `workflow`, `teammate`, `cloud session`, `MCP task`, or
   a type added later. It will wake the chat when it ends. The one exception: an agent the
   transcript proves comes from an earlier request does not hold back the notification, so
   a hung agent cannot mute the chat for good.
2. A running **shell or monitor** launched for your current request means **still working**.
3. Otherwise the chat is **finished**, and leftovers are named in the message.

Unknowns lean towards notifying, so the fix can never make a chat go quiet:
- **Older Claude Code** (no `background_tasks`): finished, as in the original.
- **Unreadable transcript, last prompt not found, or the 1.5 s scan budget runs out:** shells
  count as leftovers. Agents still hold back.
- **Prompt origins never seen before:** count as human.
- **Task statuses never seen before:** count as running.
- **Unchanged:** `stop_hook_active` is skipped, as before. Scheduled crons (`/loop`) hold
  nothing back.

## Evidence

- **Real payloads.** An isolated headless run of Claude Code 2.1.351 (the build bundled with the
  VS Code extension) launched one background shell and one agent. The `Stop` hook fired three
  times: `[shell, subagent]` → `[shell]` → `[]`. The original rang three times; this rings once.
  Those payloads and that transcript are the fixtures in `test/fixtures/`.
- **Real history.** `scripts/replay-transcripts.js` replayed 834 turn ends from 13 of the
  owner's transcripts (Dec 2026):

  | Running when the turn ended | Chat woke itself next (so "finished" was false) | Human typed next |
  |---|---|---|
  | background agents | 79 | 2 |
  | shells started for the current request | 390 | 54 (median 48 min later) |
  | only shells from earlier requests | 86 | 74 |
  | nothing | 17 | 103 |

  Background shells here run a median of 7 minutes (p90 36 min), so a "wait N seconds" timer
  cannot work. The rule above removes the false alarms of the first two rows (469 of 572). It
  keeps notifying for leftovers, so a dev server cannot mute a chat forever. In the 56 cases
  where the human typed while that work was still running, there is now no "finished". That
  is correct, because the chat was still waiting on its own work.

## Files

```
hook/core.js           decision, transcript scan, event + log writing, terminal fallback
hook/on-*.js           Claude Code hook entry points (Stop, PermissionRequest, PreToolUse:AskUserQuestion)
src/extension.js       VS Code: watches events, shows notifications, status bar, commands
src/router.js          pure: which window speaks, per-chat state, message wording
src/install.js         copies hooks, registers them in ~/.claude/settings.json, legacy forwarders
src/uninstall.js       vscode:uninstall: removes hooks and files
test/                  node:test suites (86 tests), incl. real-payload fixtures
scripts/package.mjs    tests, then build the .vsix (`--install` installs it)
scripts/replay-transcripts.js   the evidence replay above
```

At runtime (all under `~/.claude/hooks/`):

```
claude-notifier/core.js, on-*.js   copied from the extension on every start (only if changed)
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
- Output channel **Claude Notifier** shows what each window received and showed.
- Command **Claude Notifier: Test Notification** fires a sample "finished".

## Hook registration

`~/.claude/settings.json` gets exactly three entries, written only when they are wrong. The
write is atomic, and the original file is backed up once as `settings.json.claude-notifier-backup`:

```json
"Stop":              [{ "hooks": [{ "type": "command", "command": "node \"C:/Users/<you>/.claude/hooks/claude-notifier/on-stop.js\"", "timeout": 15 }] }],
"PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node \".../on-permission.js\"", "timeout": 15 }] }],
"PreToolUse":        [{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "node \".../on-question.js\"", "timeout": 15 }] }]
```

Hooks run under **Node** (one tested implementation, about 60 ms) instead of three PowerShell
copies (about 500 ms each just to start). Unlike the original, closing VS Code **does not**
remove the hooks. When no window is running, the hook plays the sound itself (terminal use).

## Upgrading from the original (what happens to chats already running)

Running Claude Code sessions keep the hook commands they started with: the old
`powershell -File ...\claude-notifier-on-stop.ps1`. Those three `.ps1` files are replaced by
**forwarders** to the Node hooks, so already-running chats get the new behaviour at once. While
an old extension window is still running, the hook tells it only about real finishes, using its
old signal file. Reload each VS Code window when convenient. That activates the chat names,
**Open chat**, per-chat handling and the status bar.

One-time caveat: on that reload the **old** extension's shutdown code removes its hook files
and settings entries. The new extension puts them back as it starts. Every running window
re-checks every minute and restores anything taken away. That covers another window still
on the old version closing later, or a hand edit of `settings.json`. Any restore is logged.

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
npm test                          # 86 tests, ~25 s (spawns real hook processes; no sounds: dry run)
node scripts/package.mjs --install  # tests, build claude-notifier-<version>.vsix, install into VS Code
```

Every change: bump `version` in package.json and add a CHANGELOG entry.
