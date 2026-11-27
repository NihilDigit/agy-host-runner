/**
 * Agent-side job enqueue helper (pure file write, zero network/IPC calls).
 *
 * Usage:
 *   bun enqueue.ts \
 *     --title "Sync desktop COM state" \
 *     --cwd "D:/Projects/demo" \
 *     --shell pwsh \
 *     --reason "Requires interactive WinSta0\\Default session" \
 *     --cmd "pwsh -File ./scripts/sync.ps1"
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const JOBS_DIR = process.env.AGY_JOBS_DIR || join(import.meta.dir, "state", "jobs");
mkdirSync(JOBS_DIR, { recursive: true });

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const command = (args.cmd || args.command || "").trim();
if (!command) {
  console.error(
    "Usage: bun enqueue.ts --title <title> --cmd <command> [--cwd <dir>] [--shell pwsh|powershell|cmd] [--project <name>] [--reason <why>]"
  );
  process.exit(1);
}

const ts = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
const id = `agent_${ts}_${randomBytes(3).toString("hex")}`;
const job = {
  id,
  title: (args.title || command.slice(0, 60)).trim(),
  reason: args.reason ? args.reason.trim() : undefined,
  cwd: (args.cwd || process.cwd()).trim(),
  shell: args.shell === "powershell" || args.shell === "cmd" ? args.shell : "pwsh",
  command,
  project: args.project ? args.project.trim() : undefined,
  status: "pending",
  createdAt: new Date().toISOString(),
  stdout: "",
  stderr: "",
};

const filePath = join(JOBS_DIR, `${id}.json`);
writeFileSync(filePath, JSON.stringify(job, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ enqueued: true, id, file: filePath }, null, 2));
