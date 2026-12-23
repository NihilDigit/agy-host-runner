---
name: host-runner
description: Run scheduled Gradle/Kotlin builds across multi-project worktrees and interactive Windows desktop commands (WinSta0\Default) via the local file-IPC Host Runner (agy-host-runner).
---

# Host Runner (`agy-host-runner`)

Use **Host Runner** for:

1. **All Gradle / Kotlin builds and tests** (`./gradlew ...`, `./gradlew.bat ...`) across any project or git worktree. Host Runner serializes the `gradle` lane (default concurrency `1`), enforces per-workspace locks, streams stdout/stderr live, and automatically cleans up orphaned builds if the calling terminal is killed.
2. **Interactive `WinSta0\Default` desktop tasks**: visible GUI windows (Compose Desktop, Win32/WPF apps, local preview tools) and user-session Windows COM / ROT automation (`OneNote.Application`, Office apps, etc.).

## Do NOT use for

- Fast read-only or lightweight CLI commands (`git`, `rg`, `bun`, `python`, file edits) — run those directly in the normal terminal.

## Rules for Gradle / Multi-Worktree Development

- **Never run `./gradlew --stop` directly** in a terminal: all worktrees share `GRADLE_USER_HOME=E:/Caches/gradle`, so stopping the daemon kills builds in other active conversations.
- If a Gradle Daemon must be stopped, use `--drain-gradle-stop` so it queues behind in-flight builds and stops cleanly after they finish.
- Check `--status` or `--tail latest` when a build is queued or slow instead of guessing or killing daemons.

## Invocation

Run a build or synchronous command (output streams live; exit code matches the child process):

```powershell
bun E:/Codes/agy-host-runner/run.ts --cwd "<working-directory>" --cmd "<exact command>"
```

Launch a visible GUI window without blocking (`--detach` returns immediately with PID):

```powershell
bun E:/Codes/agy-host-runner/run.ts --cwd "<working-directory>" --detach --cmd "<gui command>"
```

Inspect & control lifecycle:

```powershell
bun E:/Codes/agy-host-runner/run.ts --status
bun E:/Codes/agy-host-runner/run.ts --tail [<jobId>|latest] [--lines 80]
bun E:/Codes/agy-host-runner/run.ts --cancel <jobId>
bun E:/Codes/agy-host-runner/run.ts --drain-gradle-stop --cwd "<working-directory>"
```

Options:
- `--shell pwsh|powershell|cmd` (`pwsh` default; use `powershell` for Windows PowerShell 5.1 `[ref]` COM interop).
- `--lane gradle|host|default` (auto-inferred from command/`--detach` when omitted).
- `--timeout <ms>` (default `600000` for `gradle`, `120000` otherwise; counted only after execution starts, excluding queue wait).
- `--json` to print full job JSON; `--quiet` to suppress `[host-runner]` lifecycle lines; `--no-wait` to queue without blocking.

Exit codes: `125` daemon offline (ask user to start `start.cmd` or `install-autostart.ps1` in their desktop session), `124` timed out, `130` cancelled.
