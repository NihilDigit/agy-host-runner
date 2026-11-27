# agy-dashboard · Host Runner

Zero-dependency **Material 3 Expressive** local command queue & runner for AI coding agents on Windows.

## Why this exists

On Windows, agentic IDEs and CLIs (such as Google Antigravity) often spawn child shells attached to an isolated, non-interactive Win32 desktop (`WinSta0\exebox-...`) even when AppContainer sandboxing is disabled (`Turbo` mode) so console windows do not flash over your screen.

Because Windows COM LocalServer32 / Running Object Table (`ROT`) registration is scoped by **Win32 Desktop** and **Integrity Level (`Medium IL`)**:
- Calling `OneNote.Application`, `Excel.Application`, or other user-session COM servers from `WinSta0\exebox-...` hangs or spawns a conflicting headless process;
- Elevating via UAC (`RunAs` → `High IL`) breaks COM binding against `Medium IL` desktop apps with `0x80080005 (CO_E_SERVER_EXEC_FAILURE)`;
- Launching interactive GUI windows (Compose Desktop, Win32/WPF previews, hardware tools) inside `exebox-...` renders them invisible.

**Host Runner** solves all three cleanly with a pure file-based handoff:
1. You launch `server.ts` once in your normal user session (`WinSta0\Default`, `Medium IL`) — manually or via silent `HKCU\...\Run` login auto-start.
2. Whenever an agent needs to run a desktop COM or GUI command in **any** repository, it runs `enqueue.ts`, writing a plain `pending` JSON file into `state/jobs/` (zero network calls from the agent).
3. The **Material 3 Expressive** web UI (`http://127.0.0.1:18765`) surfaces the queued command via `fs.watch` + Server-Sent Events (with optional Web Notifications). You inspect/edit the command and click **Run**.
4. Live `stdout`, `stderr`, and `exitCode` stream to the UI and persist atomically back to `state/jobs/<id>.json` for the agent to read.

---

## Quick start

Requires [Bun](https://bun.sh) (`>= 1.1`) on Windows 10/11 (x64 or ARM64). Zero `npm install` needed at runtime.

```powershell
# Start in foreground and open http://127.0.0.1:18765
.\start.cmd

# Or register silent background auto-start on Windows login (and launch immediately)
pwsh -File .\install-autostart.ps1

# Remove login auto-start
pwsh -File .\install-autostart.ps1 -Remove
```

## Enqueueing commands from an Agent

```powershell
bun D:/Codes/agy-dashboard/enqueue.ts `
  --title "Export OneNote page" `
  --cwd "D:/Codes/my-project" `
  --shell pwsh `
  --reason "Requires interactive WinSta0\Default COM session" `
  --cmd "pwsh -File ./scripts/sync.ps1"
```

Supported `--shell` values: `pwsh` (PowerShell 7, default), `powershell` (Windows PowerShell 5.1 for `[ref]` COM interop), and `cmd`.

A ready-to-use agent skill definition is included at [`skills/host-runner/SKILL.md`](skills/host-runner/SKILL.md).

## Security model

- Binds strictly to `127.0.0.1` (`AGY_DASHBOARD_PORT`, default `18765`).
- Generates an ephemeral 192-bit CSRF token per server boot injected only into the rendered HTML document (`x-agy-ui-token` + strict `Origin` check), ensuring commands are executed **only** when triggered by the user in the browser UI.

## License

[MIT](LICENSE)
