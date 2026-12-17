# Changelog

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
