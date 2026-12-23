import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DAEMON_VERSION,
  type DaemonInfo,
  inferLane,
  isProcessAlive,
  jobCancelPath,
  jobErrLogPath,
  jobHeartbeatPath,
  jobJsonPath,
  jobOutLogPath,
  type JobRecord,
  killProcessTree,
  type LaneKind,
  type LaneSnapshot,
  normalizeWorkspaceKey,
  type QueuedJobSnapshot,
  readJsonSafe,
  type RunningJobSnapshot,
  type ShellKind,
  shortCwdLabel,
  TERMINAL_STATUSES,
  writeJsonAtomic,
} from "./ipc";

export interface DaemonOptions {
  stateDir?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxRetainedJobs?: number;
  defaultTimeoutMs?: number;
  gradleTimeoutMs?: number;
  gradleConcurrency?: number;
  defaultConcurrency?: number;
  hostConcurrency?: number;
  clientHeartbeatTimeoutMs?: number;
}

interface RunningEntry {
  job: JobRecord;
  proc: ReturnType<typeof Bun.spawn>;
  timer: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  cancelled: boolean;
  cancelReason?: string;
}

function buildShellArgs(shell: ShellKind, command: string): string[] {
  if (shell === "powershell") {
    return [
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " + command,
    ];
  }
  if (shell === "cmd") {
    return ["cmd.exe", "/d", "/s", "/c", command];
  }
  return [
    "pwsh",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " + command,
  ];
}

async function pumpStream(
  stream: ReadableStream<Uint8Array> | null,
  onChunk: (text: string) => void
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const dec = new TextDecoder("utf-8", { fatal: false });
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) onChunk(dec.decode(value, { stream: true }));
  }
  const tail = dec.decode();
  if (tail) onChunk(tail);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function createHostRunnerDaemon(opts: DaemonOptions = {}) {
  const rootDir = import.meta.dir;
  const stateDir = opts.stateDir ?? process.env.AGY_STATE_DIR ?? join(rootDir, "state");
  const jobsDir = join(stateDir, "jobs");
  const daemonFile = join(stateDir, "daemon.json");
  const pollIntervalMs = opts.pollIntervalMs ?? 150;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 2000;
  const maxRetainedJobs = opts.maxRetainedJobs ?? 200;
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? 120_000;
  const gradleTimeoutMs = opts.gradleTimeoutMs ?? 600_000;
  const clientHeartbeatTimeoutMs = opts.clientHeartbeatTimeoutMs ?? 12_000;

  const laneLimits: Record<LaneKind, number> = {
    gradle: opts.gradleConcurrency ?? parsePositiveInt(process.env.AGY_GRADLE_CONCURRENCY, 1),
    default: opts.defaultConcurrency ?? parsePositiveInt(process.env.AGY_DEFAULT_CONCURRENCY, 4),
    host: opts.hostConcurrency ?? 16,
  };

  mkdirSync(jobsDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const runningEntries = new Map<string, RunningEntry>();
  const activeByLane: Record<LaneKind, Set<string>> = {
    gradle: new Set(),
    default: new Set(),
    host: new Set(),
  };
  const activeWorkspaces = new Map<string, string>(); // workspaceKey -> jobId
  let latestQueuedSnapshots: QueuedJobSnapshot[] = [];
  let stopped = false;

  function buildDaemonInfo(): DaemonInfo {
    const lanes: Record<LaneKind, LaneSnapshot> = {
      gradle: {
        limit: laneLimits.gradle,
        active: activeByLane.gradle.size,
        queued: latestQueuedSnapshots.filter((q) => q.lane === "gradle").length,
      },
      default: {
        limit: laneLimits.default,
        active: activeByLane.default.size,
        queued: latestQueuedSnapshots.filter((q) => q.lane === "default").length,
      },
      host: {
        limit: laneLimits.host,
        active: activeByLane.host.size,
        queued: latestQueuedSnapshots.filter((q) => q.lane === "host").length,
      },
    };

    const runningJobs: RunningJobSnapshot[] = [];
    for (const { job } of runningEntries.values()) {
      runningJobs.push({
        id: job.id,
        lane: job.lane,
        cwd: job.cwd,
        command: job.command,
        pid: job.pid,
        startedAt: job.startedAt,
      });
    }

    return {
      pid: process.pid,
      version: DAEMON_VERSION,
      startedAt,
      heartbeatAt: new Date().toISOString(),
      lanes,
      runningJobs,
      queuedJobs: latestQueuedSnapshots,
    };
  }

  function writeHeartbeat(): void {
    try {
      writeJsonAtomic(daemonFile, buildDaemonInfo());
    } catch {}
  }

  function cleanupSidecarFiles(id: string): void {
    try {
      rmSync(jobHeartbeatPath(jobsDir, id), { force: true });
    } catch {}
    try {
      rmSync(jobCancelPath(jobsDir, id), { force: true });
    } catch {}
  }

  function isClientHeartbeatStale(job: JobRecord): boolean {
    if (job.detach || job.noWait) return false;
    const hbPath = jobHeartbeatPath(jobsDir, job.id);
    if (!existsSync(hbPath)) {
      // Allow a brief grace period right after job creation before requiring heartbeat.
      const createdMs = Date.parse(job.createdAt || "");
      if (Number.isFinite(createdMs) && Date.now() - createdMs < clientHeartbeatTimeoutMs) {
        return false;
      }
      return true;
    }
    try {
      const mtimeMs = statSync(hbPath).mtimeMs;
      return Date.now() - mtimeMs > clientHeartbeatTimeoutMs;
    } catch {
      return false;
    }
  }

  function recoverInterruptedJobs(): void {
    if (!existsSync(jobsDir)) return;
    for (const name of readdirSync(jobsDir)) {
      if (!name.endsWith(".json")) continue;
      const fullPath = join(jobsDir, name);
      const job = readJsonSafe<JobRecord>(fullPath);
      if (!job || !job.id) continue;
      if (job.status === "running" || job.status === "cancelling") {
        job.status = "failed";
        job.error = "Host Runner daemon restarted while job was running.";
        job.exitCode = -1;
        job.completedAt = new Date().toISOString();
        try {
          writeJsonAtomic(fullPath, job);
        } catch {}
        cleanupSidecarFiles(job.id);
      }
    }
  }

  function pruneOldJobs(): void {
    if (maxRetainedJobs <= 0) return;
    const completed: Array<{ id: string; completedAt: string }> = [];
    for (const name of readdirSync(jobsDir)) {
      if (!name.endsWith(".json")) continue;
      const rec = readJsonSafe<JobRecord>(join(jobsDir, name));
      if (rec && rec.id && TERMINAL_STATUSES.has(rec.status)) {
        completed.push({ id: rec.id, completedAt: rec.completedAt ?? rec.createdAt ?? "" });
      }
    }
    if (completed.length <= maxRetainedJobs) return;
    completed.sort((a, b) => a.completedAt.localeCompare(b.completedAt));
    for (const item of completed.slice(0, completed.length - maxRetainedJobs)) {
      for (const path of [
        jobJsonPath(jobsDir, item.id),
        jobOutLogPath(jobsDir, item.id),
        jobErrLogPath(jobsDir, item.id),
        jobHeartbeatPath(jobsDir, item.id),
        jobCancelPath(jobsDir, item.id),
      ]) {
        try {
          rmSync(path, { force: true });
        } catch {}
      }
    }
  }

  function cancelQueuedJob(job: JobRecord, reason: string): void {
    job.status = "cancelled";
    job.error = reason;
    job.exitCode = 130;
    job.queuePosition = undefined;
    job.blockedBy = undefined;
    job.completedAt = new Date().toISOString();
    try {
      appendFileSync(jobErrLogPath(jobsDir, job.id), `[Host Runner Cancelled] ${reason}\n`, "utf8");
    } catch {}
    try {
      writeJsonAtomic(jobJsonPath(jobsDir, job.id), job);
    } catch {}
    cleanupSidecarFiles(job.id);
  }

  function requestCancelRunning(entry: RunningEntry, reason: string): void {
    if (entry.cancelled || entry.timedOut) return;
    entry.cancelled = true;
    entry.cancelReason = reason;
    entry.job.status = "cancelling";
    try {
      writeJsonAtomic(jobJsonPath(jobsDir, entry.job.id), entry.job);
    } catch {}
    void killProcessTree(entry.proc.pid);
  }

  function checkRunningHealth(): void {
    if (stopped) return;
    for (const entry of runningEntries.values()) {
      if (entry.cancelled || entry.timedOut) continue;
      const cancelPath = jobCancelPath(jobsDir, entry.job.id);
      if (existsSync(cancelPath)) {
        requestCancelRunning(entry, "Cancelled by client request.");
        continue;
      }
      if (isClientHeartbeatStale(entry.job)) {
        requestCancelRunning(entry, "Client disconnected (heartbeat lost).");
      }
    }
  }

  function describeBlocker(job: JobRecord): string | undefined {
    if (!job.detach) {
      const wsHolderId = activeWorkspaces.get(job.workspaceKey);
      if (wsHolderId) {
        const holder = runningEntries.get(wsHolderId)?.job;
        const label = holder ? shortCwdLabel(holder.cwd) : shortCwdLabel(job.cwd);
        return `workspace (${wsHolderId} in ${label})`;
      }
    }
    const laneSet = activeByLane[job.lane];
    if (laneSet.size >= laneLimits[job.lane]) {
      const firstId = laneSet.values().next().value;
      const holder = firstId ? runningEntries.get(firstId)?.job : undefined;
      if (holder) {
        return `lane:${job.lane} (${holder.id} in ${shortCwdLabel(holder.cwd)})`;
      }
      return `lane:${job.lane}`;
    }
    return undefined;
  }

  async function executeJob(job: JobRecord): Promise<void> {
    const targetPath = jobJsonPath(jobsDir, job.id);
    const outPath = jobOutLogPath(jobsDir, job.id);
    const errPath = jobErrLogPath(jobsDir, job.id);
    const outName = `${job.id}.out.log`;
    const errName = `${job.id}.err.log`;

    const releaseLocks = () => {
      activeByLane[job.lane].delete(job.id);
      if (!job.detach && activeWorkspaces.get(job.workspaceKey) === job.id) {
        activeWorkspaces.delete(job.workspaceKey);
      }
      runningEntries.delete(job.id);
      cleanupSidecarFiles(job.id);
    };

    try {
      writeFileSync(outPath, "", "utf8");
      writeFileSync(errPath, "", "utf8");

      if (!existsSync(job.cwd)) {
        job.status = "failed";
        job.error = `Working directory does not exist: ${job.cwd}`;
        job.exitCode = 1;
        job.queuePosition = undefined;
        job.blockedBy = undefined;
        job.stdoutLog = outName;
        job.stderrLog = errName;
        job.completedAt = new Date().toISOString();
        appendFileSync(errPath, `[Host Runner Error] ${job.error}\n`, "utf8");
        writeJsonAtomic(targetPath, job);
        releaseLocks();
        writeHeartbeat();
        schedule();
        return;
      }

      job.status = "running";
      job.startedAt = new Date().toISOString();
      job.queuePosition = undefined;
      job.blockedBy = undefined;
      job.stdoutLog = outName;
      job.stderrLog = errName;
      job.exitCode = null;
      writeJsonAtomic(targetPath, job);

      const argv = buildShellArgs(job.shell, job.command);
      const env = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };

      if (job.detach) {
        const proc = Bun.spawn(argv, {
          cwd: job.cwd,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          env,
        });
        proc.unref();
        job.pid = proc.pid;
        job.status = "detached";
        job.exitCode = 0;
        job.completedAt = new Date().toISOString();
        writeJsonAtomic(targetPath, job);
        releaseLocks();
        pruneOldJobs();
        writeHeartbeat();
        schedule();
        return;
      }

      const proc = Bun.spawn(argv, {
        cwd: job.cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      job.pid = proc.pid;
      writeJsonAtomic(targetPath, job);

      const fallbackTimeout = job.lane === "gradle" ? gradleTimeoutMs : defaultTimeoutMs;
      const timeoutMs =
        typeof job.timeoutMs === "number" && job.timeoutMs > 0 ? job.timeoutMs : fallbackTimeout;

      const entry: RunningEntry = {
        job,
        proc,
        timedOut: false,
        cancelled: false,
        timer: setTimeout(() => {
          entry.timedOut = true;
          void killProcessTree(proc.pid);
        }, timeoutMs),
      };
      runningEntries.set(job.id, entry);
      writeHeartbeat();

      try {
        await Promise.all([
          pumpStream(proc.stdout, (chunk) => {
            try {
              appendFileSync(outPath, chunk, "utf8");
            } catch {}
          }),
          pumpStream(proc.stderr, (chunk) => {
            try {
              appendFileSync(errPath, chunk, "utf8");
            } catch {}
          }),
        ]);

        const code = await proc.exited;
        clearTimeout(entry.timer);

        if (entry.timedOut) {
          job.status = "timed_out";
          job.error = `Command timed out after ${timeoutMs}ms.`;
          job.exitCode = 124;
          try {
            appendFileSync(errPath, `\n[Host Runner Timeout] ${job.error}\n`, "utf8");
          } catch {}
        } else if (entry.cancelled) {
          job.status = "cancelled";
          job.error = entry.cancelReason ?? "Cancelled.";
          job.exitCode = 130;
          try {
            appendFileSync(errPath, `\n[Host Runner Cancelled] ${job.error}\n`, "utf8");
          } catch {}
        } else {
          job.exitCode = code;
          job.status = code === 0 ? "succeeded" : "failed";
        }
        job.completedAt = new Date().toISOString();
        writeJsonAtomic(targetPath, job);
      } catch (err: any) {
        clearTimeout(entry.timer);
        job.status = "failed";
        job.error = err?.message || String(err);
        job.exitCode = -1;
        job.completedAt = new Date().toISOString();
        try {
          appendFileSync(errPath, `\n[Spawn Error] ${job.error}\n`, "utf8");
        } catch {}
        writeJsonAtomic(targetPath, job);
      } finally {
        releaseLocks();
        pruneOldJobs();
        writeHeartbeat();
        schedule();
      }
    } catch (err: any) {
      job.status = "failed";
      job.error = err?.message || String(err);
      job.exitCode = -1;
      job.completedAt = new Date().toISOString();
      try {
        writeJsonAtomic(targetPath, job);
      } catch {}
      releaseLocks();
      writeHeartbeat();
      schedule();
    }
  }

  function schedule(): void {
    if (stopped || !existsSync(jobsDir)) return;

    checkRunningHealth();

    const queued: JobRecord[] = [];
    for (const name of readdirSync(jobsDir)) {
      if (!name.endsWith(".json")) continue;
      const job = readJsonSafe<JobRecord>(join(jobsDir, name));
      if (!job || !job.id || job.status !== "queued") continue;
      if (runningEntries.has(job.id)) continue;

      if (!job.lane) job.lane = inferLane(job.command, job.detach);
      if (!job.workspaceKey) job.workspaceKey = normalizeWorkspaceKey(job.cwd);

      if (existsSync(jobCancelPath(jobsDir, job.id))) {
        cancelQueuedJob(job, "Cancelled by client while queued.");
        continue;
      }
      if (isClientHeartbeatStale(job)) {
        cancelQueuedJob(job, "Client disconnected while queued.");
        continue;
      }
      queued.push(job);
    }

    queued.sort((a, b) => {
      const cmp = (a.createdAt || "").localeCompare(b.createdAt || "");
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });

    const stillQueued: JobRecord[] = [];
    let stateChanged = false;

    for (const job of queued) {
      const laneFree = activeByLane[job.lane].size < laneLimits[job.lane];
      const wsFree = job.detach || !activeWorkspaces.has(job.workspaceKey);

      if (laneFree && wsFree) {
        activeByLane[job.lane].add(job.id);
        if (!job.detach) {
          activeWorkspaces.set(job.workspaceKey, job.id);
        }
        stateChanged = true;
        void executeJob(job);
      } else {
        stillQueued.push(job);
      }
    }

    const posByLane: Record<LaneKind, number> = { gradle: 0, default: 0, host: 0 };
    const nextQueuedSnapshots: QueuedJobSnapshot[] = [];

    for (const job of stillQueued) {
      posByLane[job.lane] += 1;
      const pos = posByLane[job.lane];
      const blockedBy = describeBlocker(job);

      if (job.queuePosition !== pos || job.blockedBy !== blockedBy) {
        job.queuePosition = pos;
        job.blockedBy = blockedBy;
        stateChanged = true;
        try {
          writeJsonAtomic(jobJsonPath(jobsDir, job.id), job);
        } catch {}
      }

      nextQueuedSnapshots.push({
        id: job.id,
        lane: job.lane,
        cwd: job.cwd,
        command: job.command,
        queuePosition: pos,
        blockedBy,
        createdAt: job.createdAt,
      });
    }

    if (
      stateChanged ||
      nextQueuedSnapshots.length !== latestQueuedSnapshots.length
    ) {
      latestQueuedSnapshots = nextQueuedSnapshots;
      writeHeartbeat();
    } else {
      latestQueuedSnapshots = nextQueuedSnapshots;
    }
  }

  recoverInterruptedJobs();
  writeHeartbeat();
  schedule();

  let watchDebounce: ReturnType<typeof setTimeout> | null = null;
  const fsWatcher = watch(jobsDir, (_event, fileName) => {
    if (stopped) return;
    if (typeof fileName === "string" && (fileName.endsWith(".json") || fileName.endsWith(".cancel"))) {
      if (watchDebounce) clearTimeout(watchDebounce);
      watchDebounce = setTimeout(schedule, 25);
    }
  });

  const pollTimer = setInterval(schedule, pollIntervalMs);
  const heartbeatTimer = setInterval(writeHeartbeat, heartbeatIntervalMs);

  return {
    stateDir,
    jobsDir,
    daemonFile,
    stop() {
      if (stopped) return;
      stopped = true;
      if (watchDebounce) clearTimeout(watchDebounce);
      clearInterval(pollTimer);
      clearInterval(heartbeatTimer);
      fsWatcher.close();
      for (const entry of runningEntries.values()) {
        clearTimeout(entry.timer);
        void killProcessTree(entry.proc.pid);
      }
      runningEntries.clear();
      activeByLane.gradle.clear();
      activeByLane.default.clear();
      activeByLane.host.clear();
      activeWorkspaces.clear();
      const current = readJsonSafe<DaemonInfo>(daemonFile);
      if (current?.pid === process.pid) {
        try {
          rmSync(daemonFile, { force: true });
        } catch {}
      }
    },
  };
}

if (import.meta.main) {
  const rootDir = import.meta.dir;
  const stateDir = process.env.AGY_STATE_DIR ?? join(rootDir, "state");
  const daemonFile = join(stateDir, "daemon.json");
  const existing = readJsonSafe<DaemonInfo>(daemonFile);
  if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
    const ageMs = Date.now() - Date.parse(existing.heartbeatAt || "");
    if (Number.isFinite(ageMs) && ageMs < 15_000) {
      console.log(`Host Runner daemon is already running (pid=${existing.pid}).`);
      process.exit(0);
    }
  }

  const inst = createHostRunnerDaemon();
  console.log(
    `Host Runner daemon v${DAEMON_VERSION} started (pid=${process.pid}, jobsDir=${inst.jobsDir})`
  );

  const shutdown = () => {
    inst.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
