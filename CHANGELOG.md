# Changelog

## [99.2.0] - 2026-12-18

### Fixed

- **A finish rings only once the chat has stayed quiet for 15 s.** Many false rings were chats
  that "finished" and went on within seconds:
  - a background report queued while the last reply was still being written;
  - `/goal` (or another Stop hook) making Claude continue;
  - an automatic retry.

  The Stop hook now starts a small hidden process (`hook/confirm.js`). It watches the
  transcript and rings only if no new turn starts. Claude Code does not wait for it.
  - It waits up to 60 s when something is known to be coming: a `/goal` verdict, or a report
    already queued when the turn ended.
  - It also waits for the chat's Stop hooks to finish (up to 30 s). Claude Code records a
    summary once they have all run, and a `/goal` verdict always comes before it (1,128
    December Stops, no exception). So a goal set megabytes back in the transcript is still
    caught, and a goal that was not checked at this Stop no longer holds the ring for 60 s.
    It waits only if the chat's previous Stop recorded a summary.
  - A met or impossible goal rings as soon as the verdict lands. "Not met" stays quiet,
    because Claude goes on.
  - Questions and permission requests still ring at once.
  - Replayed on 3,898 real Stops in 326 transcripts from December 2026, with the real
    `core.js` deciding: false rings 196 → 109 (December-dated Stops: 65 → 28). No ring you
    needed was lost. The 255 Stops no longer rung are all you typing or running a command
    within the wait, so you were at the chat (6 of them are messages from another Claude
    Desktop session that the labels count as typing). A ring now comes a median 17.6 s after
    the turn's last reply (it was 2.6 s).
- **`/goal` runs** rang when the goal's first turn ended, although Claude went on, and usually
  stayed silent at the real end: every later Stop of the run has `stop_hook_active` set, and
  those were skipped. Each Stop is now judged like any other, then waits for the goal's
  verdict.
- **A turn that ends on an API error** (rate limit, server error, signed out, reply too long)
  ran Claude Code's `StopFailure` hook instead of `Stop`, so nothing rang. December had 61
  such endings, 45 of them rate limits. Now it rings **Claude stopped: \<chat\>**, naming the
  error.
- **Dev servers and watchers no longer hold a finish back for good.** A shell that never ends
  by itself held the ring forever when started for your request: `npm run dev`, `vite`,
  `uvicorn`, `tail -f`, `while true` loops, "Start the server". This hit 23 real chats, with
  gaps of up to 9.5 hours. They are now named as left running. Finite look-alikes still hold:
  "wait for the server", "… until …", "… then …". Monitors are unchanged.
- **Agents you message with SendMessage** (revived, or still running) now count as working
  for the request that messaged them. Before, one chat rang "finished" while 5 revived agents
  ran.
- **Who started a turn** now comes from the turn's own `turnOrigin` field. It is the same on
  every entry of a turn (checked on 857 real turns). More automated origins count as the chat
  waking itself: coordinator, plugin, observer, auto-continuation, and /loop wake-ups.
- **Claude Code's housekeeping tasks** (memory consolidation, auto-mode scan) never hold a
  ring back.
- **Chat titles with typographic quotes** (`’`) broke the Windows balloon. PowerShell ends a
  string at `‘ ’ ‚ ‛` too. Text now reaches PowerShell as base64.
- **Permission and question hooks** read only the transcript's end, for the chat's title.
  Claude Code waits for them before showing its dialog, and on a long chat they read 33 MB.
- **An old 99.0.0 window reloading no longer strips the hooks.** While such a window runs,
  the hook lists VS Code's main process in the old marker folder. The old shutdown then skips
  its teardown, which deleted every notifier hook and could rewrite an unreadable
  settings.json as `{}`.
- **Question and permission sounds** while an old 99.0.0 window runs: that window shows only a
  toast (its PowerShell hooks used to play the sound), so the hook plays it.
- **The right window speaks, and exactly one.**
  - A chat is shown by the window holding the folder it was launched in (from Claude Code's
    session registry), even after a Bash `cd` elsewhere. Before, such a chat could be
    announced by the wrong window, or by none.
  - An event left for another window is taken over if that window closes or reloads before
    showing it, or hangs for 10 s. Before, it was lost.
  - A window claims an event by creating a lock file that only one window can create, so two
    windows can never both show it. A rename is not enough on Windows: when two windows open
    the file at once, both renames succeed (82 of 400 raced files went to both windows; 0
    with the lock).
- **Open chat keeps your layout.** Claude Code's open command, called without its last
  argument, switched your preferred chat location to the panel.
- **Two windows on different versions** no longer overwrite each other's hook files every
  minute. The hooks carry a `version` stamp, and an older window never writes over newer
  hooks.
- **Uninstall** leaves the hook files alone if it could not update settings.json (file
  locked or invalid), so settings.json never points at deleted files. It retries 5 times.
- **settings.json is not rewritten** just because it has an empty hook list of its own (such
  as `"Notification": []`).
- A chat whose Claude process has exited stops counting as working in the status bar.

### Changed

- The hook log has `goal` and `queuedReport` fields, and a `confirm` line for each finish
  that says whether it rang and after how long.
- Corrected in the docs:
  - Claude Code picks up settings.json hook changes in running chats.
  - The 4 s watchdog cannot interrupt the synchronous scan; Claude Code's 15 s hook timeout
    is the real bound.

## [99.1.3] - 2026-12-18

### Fixed

- **Who started a turn** is now read from the turn's first entry. Two gaps showed up in the
  live log and in 296 real transcripts:
  - Turns started by another session, a cross-session idle notice or a schedule begin with
    a *meta* entry. Those were not recognised as the chat waking itself, so agents from an
    earlier message did not hold back the ring.
  - Lines later in a turn can look like something you typed: `/model` and its output,
    "[Request interrupted by user]", text injected by tools. The first such line the scan
    met decided the turn, and it also moved the "your last message" boundary. Output of
    local commands and interruptions are now never a prompt.
- On 800 real turns, cut where their `Stop` fires: 793 right, 7 unknown (falls back safely),
  0 wrong. Before: 775 / 24 / 1. The scan still takes 9 to 109 ms on 100 to 183 MB transcripts.

## [99.1.2] - 2026-12-18

### Fixed

- **"Finished" each time an older agent reported back.** If you sent a new message while a
  chat's agents were running, those agents counted as "from an earlier request" and stopped
  holding the notification back. Each one that later reported back woke the chat, and each
  wake-up rang "finished (2 agents from an earlier request still running)". Seen live on
  2026-12-18: one chat rang 3 times in 8 minutes. The hook now reads who started the turn
  (from the `Stop` input's `prompt_id`). A turn the chat started itself waits for every
  running agent. A turn you started still rings when Claude has answered you, and names the
  older agents.
- Replay over 296 real transcripts (6,011 turn ends): 47 fewer false rings than 99.1.1, and
  no turn end where you typed next goes quiet. The replay now counts a task as running only
  when the transcript shows it launched before and reported back after the turn end. The
  earlier replay counted tasks whose end was never recorded as running for days. It
  separated neither "from an earlier request" nor who started the turn, which is how this
  case was missed.
- The hook log has a `turn` field (`human` / `wake`).

## [99.1.1] - 2026-12-18

### Fixed

- The extension was switched off in Restricted Mode windows (folders not marked as trusted):
  no status bar item, and that window could not own its chats' notifications. It now runs
  there too. It never reads or runs anything from the workspace.
- Under heavy CPU load the check "is this old-version window really VS Code?" (`tasklist`)
  could time out. The hook then assumed the window was alive and kept that guess for
  10 minutes, so a real finish could go to a window that no longer existed and never ring.
  A non-answer now counts as "no" (the hook rings itself) and is retried after a minute.
  The check is capped at 2 s, so it always fits inside the hook's 4 s watchdog. This check
  only matters until every window has reloaded onto this version.

## [99.1.0] - 2026-12-18

Fork of 2.2.0. Fixes "Claude has finished the task." ringing when only one of a chat's
background agents (or shells) finished.

### Fixed

- **False "finished".** The `Stop` hook now reads `background_tasks` and the transcript.
  It notifies only when no background agent is running and no background shell started for
  the current request is running. On 834 real turn ends, this removes 469 of 572 false alarms.
- **Which chat?** Notifications name the chat (custom title, else VS Code's title). They have
  an **Open chat** button that brings that chat to the front.
- Every VS Code window rang for every event. Now only the window holding the chat does.
- One global debounce: a chat still working could swallow another chat's "finished", and two
  chats finishing together rang once. State is now per chat.
- Closing VS Code removed the hooks from `~/.claude/settings.json`, so terminal sessions went
  silent. Hooks now stay until the extension is uninstalled.
- A single overwritten signal file could lose events when two chats stopped together. Each
  hook call now writes its own event file (atomic rename). A 1.5 s poll backs up `fs.watch`.
- A crashed window whose PID got reused could silence notifications indefinitely. Window
  markers now carry a 60 s heartbeat and count only while fresh. Old-version markers are
  accepted only if the PID really is a VS Code process.
- Setup ran once per window start, so an old window closing later could strip the hooks
  for good. Every window now re-checks every minute, restores what is missing and logs it.
- Any hook entry containing "claude-notifier" was removed, including unrelated hooks and
  user hooks sharing an entry with ours. Now only the exact notifier scripts are touched.
- `settings.json` could lose a concurrent edit, and could be half-written if a rename
  failed. It is now re-read before the swap, with no in-place fallback, and symlinks are
  followed.

### Changed

- Hooks run under Node (`hook/*.js`, one shared implementation) instead of PowerShell. They
  take ~60 ms instead of ~500 ms, and the terminal fallback plays sounds detached, so Claude
  Code never waits for a sound.
- The old `.ps1` hook paths become forwarders, so sessions started before the upgrade get
  the fix without restarting.
- Status bar shows `Claude · N working` while chats wait on background work (tooltip lists them).

### Added

- Commands: **Show Hook Log** (`~/.claude/hooks/claude-notifier/notifier.log`), **Test Notification**.
- 86 tests, including real Claude Code 2.1.351 payloads and a regression proof that the
  original hook rang "done" for a chat still running an agent. Every fix was checked by
  undoing it and seeing a test fail.
- One log for everything: hook verdicts and what each window showed, dropped or restored.
