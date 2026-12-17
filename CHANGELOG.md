# Changelog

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
  markers now carry a 60 s heartbeat and count only while fresh.

### Changed

- Hooks run under Node (`hook/*.js`, one shared implementation) instead of PowerShell. They
  take ~60 ms instead of ~500 ms, and the terminal fallback plays sounds detached, so Claude
  Code never waits for a sound.
- The old `.ps1` hook paths become forwarders, so sessions started before the upgrade get
  the fix without restarting.
- Status bar shows `Claude · N working` while chats wait on background work (tooltip lists them).

### Added

- Commands: **Show Hook Log** (`~/.claude/hooks/claude-notifier/notifier.log`), **Test Notification**.
- 66 tests, including real Claude Code 2.1.351 payloads and a regression proof that the
  original hook rang "done" for a chat still running an agent.
