---
name: host-runner
description: Enqueue Windows desktop COM, GUI, or interactive WinSta0\Default commands into the local AGY Host Runner queue when headless agent shells run inside an isolated non-interactive Win32 desktop (such as exebox).
---

# Host Runner (`agy-dashboard`)

When a command requires the user's interactive Windows desktop (`WinSta0\Default` at `Medium IL`)—for example, automating `OneNote.Application` / Office COM servers or launching visible desktop GUI windows—enqueue it as a local JSON job file rather than invoking COM directly from a headless `exebox` desktop:

```powershell
bun <path-to-agy-dashboard>/enqueue.ts `
  --title "Short human-readable summary" `
  --cwd "<working-directory>" `
  --shell pwsh `
  --reason "Why interactive WinSta0\Default is needed" `
  --cmd "<exact command>"
```

## Workflow

1. `enqueue.ts` performs a pure disk write to `state/jobs/<id>.json` (`status: "pending"`). Never call `127.0.0.1:18765` from the agent.
2. Tell the user the task is queued in **Host Runner** (`http://127.0.0.1:18765`) for one-click approval.
3. Once the user clicks **Run**, live `stdout`, `stderr`, and `exitCode` are written back to `state/jobs/<id>.json`.
