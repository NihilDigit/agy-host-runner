# agy-host-runner

Headless file-IPC Host Runner and local build scheduler for Antigravity (`agy`) on Windows. Runs commands in the user's `WinSta0\Default` desktop session with lane concurrency limits, per-workspace mutex locks, real-time log streaming, and client-disconnect orphan cleanup.

## Start daemon

Requires Bun `>= 1.1` on Windows. Run from your normal desktop session:

```powershell
# Foreground
.\start.cmd

# Silent background auto-start on Windows login
pwsh -File .\install-autostart.ps1

# Remove login auto-start
pwsh -File .\install-autostart.ps1 -Remove
```

## Usage

```powershell
# Run a Gradle build through the serialized gradle lane (streams output live)
bun E:/Codes/agy-host-runner/run.ts --cwd "E:/Codes/piko" --cmd "./gradlew :desktopApp:compileKotlinDesktop"

# Launch a visible GUI window without blocking
bun E:/Codes/agy-host-runner/run.ts --cwd "E:/Codes/piko" --detach --cmd "pwsh -File scripts/run-desktop.ps1"

# Inspect active/queued jobs, tail logs, cancel, or safely drain & stop Gradle Daemon
bun E:/Codes/agy-host-runner/run.ts --status
bun E:/Codes/agy-host-runner/run.ts --tail latest
bun E:/Codes/agy-host-runner/run.ts --cancel <jobId>
bun E:/Codes/agy-host-runner/run.ts --drain-gradle-stop --cwd "E:/Codes/piko"
```

Options:
- `--shell pwsh|powershell|cmd` (default `pwsh`)
- `--lane gradle|host|default` (auto-inferred: `gradlew`/`gradle` → `gradle`, `--detach` → `host`, otherwise `default`)
- `--timeout <ms>` (default `600000` for `gradle`, `120000` otherwise; starts counting only after execution begins)
- `--detach`, `--no-wait`, `--json`, `--quiet`

Concurrency defaults (override via env): `AGY_GRADLE_CONCURRENCY=1`, `AGY_DEFAULT_CONCURRENCY=4`.

Exit codes: `125` daemon offline, `124` timed out, `130` cancelled.

Agent usage prompt: [skills/host-runner/SKILL.md](skills/host-runner/SKILL.md).

## License

[MIT](LICENSE)
