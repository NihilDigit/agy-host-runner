import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type ShellKind = "pwsh" | "powershell" | "cmd";
export type LaneKind = "gradle" | "host" | "default";
export type JobStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "detached";

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "detached",
]);

export const DAEMON_VERSION = "0.3.0";

export interface JobRecord {
  id: string;
  title?: string;
  cwd: string;
  workspaceKey: string;
  shell: ShellKind;
  lane: LaneKind;
  command: string;
  detach?: boolean;
  noWait?: boolean;
  timeoutMs?: number;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  queuePosition?: number;
  blockedBy?: string;
  pid?: number;
  exitCode?: number | null;
  stdoutLog?: string;
  stderrLog?: string;
  stdout?: string;
  stderr?: string;
  error?: string;
}

export interface LaneSnapshot {
  limit: number;
  active: number;
  queued: number;
}

export interface RunningJobSnapshot {
  id: string;
  lane: LaneKind;
  cwd: string;
  command: string;
  pid?: number;
  startedAt?: string;
}

export interface QueuedJobSnapshot {
  id: string;
  lane: LaneKind;
  cwd: string;
  command: string;
  queuePosition: number;
  blockedBy?: string;
  createdAt: string;
}

export interface DaemonInfo {
  pid: number;
  version?: string;
  startedAt: string;
  heartbeatAt: string;
  lanes?: Record<LaneKind, LaneSnapshot>;
  runningJobs?: RunningJobSnapshot[];
  queuedJobs?: QueuedJobSnapshot[];
}

export function normalizeWorkspaceKey(cwd: string): string {
  return resolve(cwd).replace(/[\\/]+$/, "").toLowerCase();
}

export function shortCwdLabel(cwd: string): string {
  const normalized = resolve(cwd).replace(/[\\/]+$/, "");
  const leaf = basename(normalized);
  const parent = basename(dirname(normalized));
  if (parent && parent !== normalized && !parent.endsWith(":")) {
    return `${parent}/${leaf}`;
  }
  return leaf || normalized;
}

export function inferLane(command: string, detach?: boolean): LaneKind {
  if (detach) return "host";
  if (/(^|[\s"'&;|])(\.?[\\/])?gradlew(\.bat)?(\s|$|["'&;|])/i.test(command)) {
    return "gradle";
  }
  if (/(^|[\s"'&;|])gradle(\.bat)?(\s|$|["'&;|])/i.test(command)) {
    return "gradle";
  }
  return "default";
}

export function safeJobId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "");
}

export function jobJsonPath(jobsDir: string, id: string): string {
  return join(jobsDir, `${safeJobId(id)}.json`);
}

export function jobOutLogPath(jobsDir: string, id: string): string {
  return join(jobsDir, `${safeJobId(id)}.out.log`);
}

export function jobErrLogPath(jobsDir: string, id: string): string {
  return join(jobsDir, `${safeJobId(id)}.err.log`);
}

export function jobHeartbeatPath(jobsDir: string, id: string): string {
  return join(jobsDir, `${safeJobId(id)}.hb`);
}

export function jobCancelPath(jobsDir: string, id: string): string {
  return join(jobsDir, `${safeJobId(id)}.cancel`);
}

export function touchFile(filePath: string, content?: string): void {
  try {
    writeFileSync(filePath, content ?? String(Date.now()), "utf8");
  } catch {}
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  const text = JSON.stringify(data, null, 2) + "\n";
  writeFileSync(tmp, text, "utf8");

  // Windows renameSync can transiently fail with EPERM/EBUSY when another process reads the target.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      Bun.sleepSync(15);
    }
  }

  try {
    rmSync(tmp, { force: true });
  } catch {}
  throw lastErr;
}

export function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readTextSafe(filePath: string): string {
  if (!existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      await killer.exited;
      return;
    } catch {}
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}
