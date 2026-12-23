/**
 * Headless Host Runner CLI client (pure file IPC, streaming logs, lane scheduler).
 *
 * Usage:
 *   bun run.ts --cmd "<command>" [--cwd <dir>] [--shell pwsh|powershell|cmd]
 *              [--lane gradle|host|default] [--timeout <ms>] [--detach] [--no-wait]
 *              [--json] [--quiet] [--title <title>]
 *   bun run.ts --status [--json]
 *   bun run.ts --tail [<jobId>|latest] [--lines <n>]
 *   bun run.ts --cancel <jobId>
 *   bun run.ts --drain-gradle-stop [--cwd <dir>]
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  watch,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  type DaemonInfo,
  inferLane,
  isProcessAlive,
  jobCancelPath,
  jobErrLogPath,
  jobHeartbeatPath,
  jobJsonPath,
  jobOutLogPath,
  type JobRecord,
  type LaneKind,
  normalizeWorkspaceKey,
  readJsonSafe,
  readTextSafe,
  type ShellKind,
  shortCwdLabel,
  TERMINAL_STATUSES,
  touchFile,
  writeJsonAtomic,
} from "./ipc";

interface CliOptions {
  mode: "run" | "status" | "tail" | "cancel" | "drain-gradle-stop";
  command: string;
  cwd: string;
  shell: ShellKind;
  lane?: LaneKind;
  title?: string;
  timeoutMs?: number;
  detach: boolean;
  noWait: boolean;
  json: boolean;
  quiet: boolean;
  targetJobId?: string;
  tailLines: number;
}

function parseArgs(argv: string[]): CliOptions {
  const values: Record<string, string> = {};
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    if (
      key === "detach" ||
      key === "no-wait" ||
      key === "json" ||
      key === "quiet" ||
      key === "status" ||
      key === "drain-gradle-stop"
    ) {
      flags.add(key);
    } else if (key === "tail") {
      flags.add("tail");
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        values.tail = argv[++i];
      }
    } else if (i + 1 < argv.length) {
      values[key] = argv[++i];
    }
  }

  let mode: CliOptions["mode"] = "run";
  if (flags.has("status")) mode = "status";
  else if (flags.has("tail")) mode = "tail";
  else if (values.cancel) mode = "cancel";
  else if (flags.has("drain-gradle-stop")) mode = "drain-gradle-stop";

  const command = (values.cmd || values.command || "").trim();
  const shellRaw = values.shell;
  const shell: ShellKind =
    shellRaw === "powershell" || shellRaw === "cmd" ? shellRaw : "pwsh";
  const laneRaw = values.lane;
  const lane: LaneKind | undefined =
    laneRaw === "gradle" || laneRaw === "host" || laneRaw === "default"
      ? laneRaw
      : undefined;
  const timeoutRaw = values.timeout ? Number(values.timeout) : undefined;
  const timeoutMs =
    typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? timeoutRaw
      : undefined;
  const linesRaw = values.lines ? Number(values.lines) : 80;
  const tailLines = Number.isInteger(linesRaw) && linesRaw > 0 ? linesRaw : 80;

  return {
    mode,
    command,
    cwd: resolve((values.cwd || process.cwd()).trim()),
    shell,
    lane,
    title: values.title?.trim() || undefined,
    timeoutMs,
    detach: flags.has("detach"),
    noWait: flags.has("no-wait"),
    json: flags.has("json"),
    quiet: flags.has("quiet"),
    targetJobId: values.cancel || values.tail,
    tailLines,
  };
}

function getDaemonInfo(daemonFile: string): { online: boolean; info: DaemonInfo | null } {
  const info = readJsonSafe<DaemonInfo>(daemonFile);
  if (!info) return { online: false, info: null };
  if (!isProcessAlive(info.pid)) return { online: false, info };
  const ageMs = Date.now() - Date.parse(info.heartbeatAt || "");
  return { online: Number.isFinite(ageMs) && ageMs <= 15_000, info };
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = ((ms % 60_000) / 1000).toFixed(0).padStart(2, "0");
  return `${m}m${s}s`;
}

function readChunkFromOffset(filePath: string, offset: number): { text: string; nextOffset: number } {
  if (!existsSync(filePath)) return { text: "", nextOffset: offset };
  let size = 0;
  try {
    size = statSync(filePath).size;
  } catch {
    return { text: "", nextOffset: offset };
  }
  if (size <= offset) return { text: "", nextOffset: offset };

  const toRead = size - offset;
  const buf = Buffer.allocUnsafe(toRead);
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, toRead, offset);
    return {
      text: buf.subarray(0, bytesRead).toString("utf8"),
      nextOffset: offset + bytesRead,
    };
  } catch {
    return { text: "", nextOffset: offset };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function handleStatus(daemonFile: string, json: boolean): number {
  const { online, info } = getDaemonInfo(daemonFile);
  if (json) {
    console.log(JSON.stringify({ online, daemon: info }, null, 2));
    return online ? 0 : 125;
  }
  if (!online || !info) {
    console.error("[host-runner] daemon is offline.");
    return 125;
  }
  const uptime = formatDuration(Date.now() - Date.parse(info.startedAt));
  console.log(
    `[host-runner] online pid=${info.pid} version=${info.version ?? "unknown"} uptime=${uptime}`
  );
  if (info.lanes) {
    const laneParts = (["gradle", "default", "host"] as LaneKind[]).map((k) => {
      const l = info.lanes![k];
      return `${k}=${l.active}/${l.limit}` + (l.queued > 0 ? `(+${l.queued}q)` : "");
    });
    console.log(`lanes: ${laneParts.join("  ")}`);
  }
  const running = info.runningJobs ?? [];
  const queued = info.queuedJobs ?? [];
  console.log(`running (${running.length}):`);
  for (const j of running) {
    const elapsed = j.startedAt ? formatDuration(Date.now() - Date.parse(j.startedAt)) : "?";
    console.log(
      `  ${j.id} [${j.lane}] pid=${j.pid ?? "?"} elapsed=${elapsed} cwd=${shortCwdLabel(j.cwd)} cmd=${j.command}`
    );
  }
  if (queued.length > 0) {
    console.log(`queued (${queued.length}):`);
    for (const j of queued) {
      console.log(
        `  #${j.queuePosition} ${j.id} [${j.lane}] cwd=${shortCwdLabel(j.cwd)} blockedBy=${j.blockedBy ?? "pending"} cmd=${j.command}`
      );
    }
  }
  return 0;
}

function findLatestJob(jobsDir: string): JobRecord | null {
  if (!existsSync(jobsDir)) return null;
  const records: JobRecord[] = [];
  for (const name of readdirSync(jobsDir)) {
    if (!name.endsWith(".json")) continue;
    const rec = readJsonSafe<JobRecord>(join(jobsDir, name));
    if (rec?.id) records.push(rec);
  }
  if (records.length === 0) return null;
  const running = records.find((r) => r.status === "running");
  if (running) return running;
  records.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  return records[0];
}

function tailLines(text: string, maxLines: number): string {
  if (!text) return "";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-maxLines).join("\n");
}

function handleTail(jobsDir: string, targetId: string | undefined, maxLines: number): number {
  const job =
    !targetId || targetId === "latest"
      ? findLatestJob(jobsDir)
      : readJsonSafe<JobRecord>(jobJsonPath(jobsDir, targetId));
  if (!job) {
    console.error(`[host-runner] job not found: ${targetId ?? "latest"}`);
    return 1;
  }
  console.log(
    `[host-runner] ${job.id} status=${job.status} lane=${job.lane} cwd=${shortCwdLabel(job.cwd)} cmd=${job.command}`
  );
  const out = tailLines(readTextSafe(jobOutLogPath(jobsDir, job.id)), maxLines);
  const err = tailLines(readTextSafe(jobErrLogPath(jobsDir, job.id)), maxLines);
  if (out) {
    console.log("--- stdout ---");
    console.log(out);
  }
  if (err) {
    console.log("--- stderr ---");
    console.log(err);
  }
  if (!out && !err) {
    console.log("(no output yet)");
  }
  return 0;
}

async function handleCancel(jobsDir: string, targetId: string): Promise<number> {
  const jsonPath = jobJsonPath(jobsDir, targetId);
  const job = readJsonSafe<JobRecord>(jsonPath);
  if (!job) {
    console.error(`[host-runner] job not found: ${targetId}`);
    return 1;
  }
  if (TERMINAL_STATUSES.has(job.status)) {
    console.log(`[host-runner] ${job.id} already finished (status=${job.status}).`);
    return 0;
  }
  touchFile(jobCancelPath(jobsDir, job.id), "cancel");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const latest = readJsonSafe<JobRecord>(jsonPath);
    if (latest && TERMINAL_STATUSES.has(latest.status)) {
      console.log(`[host-runner] ${job.id} ${latest.status}.`);
      return 0;
    }
    await Bun.sleep(100);
  }
  console.log(`[host-runner] cancel requested for ${job.id}.`);
  return 0;
}

async function waitForJobStreaming(
  jobsDir: string,
  daemonFile: string,
  job: JobRecord,
  opts: CliOptions
): Promise<JobRecord> {
  const jsonPath = jobJsonPath(jobsDir, job.id);
  const outPath = jobOutLogPath(jobsDir, job.id);
  const errPath = jobErrLogPath(jobsDir, job.id);
  const hbPath = jobHeartbeatPath(jobsDir, job.id);
  const streamOutput = !opts.json;
  const emitLifecycle = !opts.json && !opts.quiet;

  let outOffset = 0;
  let errOffset = 0;
  let lastQueueNotice = "";
  let announcedStart = false;
  let hadQueuedNotice = false;
  let cancellingBySignal = false;

  const flushLogs = () => {
    if (!streamOutput) return;
    const outChunk = readChunkFromOffset(outPath, outOffset);
    outOffset = outChunk.nextOffset;
    if (outChunk.text) process.stdout.write(outChunk.text);

    const errChunk = readChunkFromOffset(errPath, errOffset);
    errOffset = errChunk.nextOffset;
    if (errChunk.text) process.stderr.write(errChunk.text);
  };

  return new Promise<JobRecord>((resolvePromise, rejectPromise) => {
    let settled = false;

    const cleanup = () => {
      clearInterval(poll);
      if (hbTimer) clearInterval(hbTimer);
      watcher.close();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        rmSync(hbPath, { force: true });
      } catch {}
    };

    const finish = (rec: JobRecord) => {
      if (settled) return;
      settled = true;
      flushLogs();
      cleanup();
      resolvePromise(rec);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      flushLogs();
      cleanup();
      rejectPromise(err);
    };

    const onSignal = () => {
      if (cancellingBySignal) return;
      cancellingBySignal = true;
      if (emitLifecycle) {
        process.stderr.write(`[host-runner] cancelling ${job.id}...\n`);
      }
      touchFile(jobCancelPath(jobsDir, job.id), "sigint");
      setTimeout(() => {
        if (!settled) {
          fail(new Error("Interrupted while cancelling job."));
        }
      }, 3000);
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const hbTimer = job.detach
      ? null
      : setInterval(() => {
          touchFile(hbPath);
        }, 2000);

    const check = () => {
      flushLogs();
      const rec = readJsonSafe<JobRecord>(jsonPath);
      if (!rec) return;

      if (rec.status === "queued" && rec.blockedBy && emitLifecycle) {
        const notice = `#${rec.queuePosition ?? "?"} (lane=${rec.lane}, waiting for ${rec.blockedBy})`;
        if (notice !== lastQueueNotice) {
          lastQueueNotice = notice;
          hadQueuedNotice = true;
          process.stderr.write(`[host-runner] queued ${notice}\n`);
        }
      }

      if (rec.status === "running" && !announcedStart && emitLifecycle) {
        announcedStart = true;
        if (hadQueuedNotice || rec.lane === "gradle") {
          const waitedMs =
            rec.startedAt && rec.createdAt
              ? Date.parse(rec.startedAt) - Date.parse(rec.createdAt)
              : 0;
          process.stderr.write(
            `[host-runner] started ${rec.id} (lane=${rec.lane}, pid=${rec.pid ?? "?"}, waited=${formatDuration(waitedMs)})\n`
          );
        }
      }

      if (TERMINAL_STATUSES.has(rec.status)) {
        finish(rec);
        return;
      }

      // Enforce execution deadline only after the job actually starts running.
      if (rec.status === "running" && rec.startedAt) {
        const runTimeout = (rec.timeoutMs ?? (rec.lane === "gradle" ? 600_000 : 120_000)) + 15_000;
        if (Date.now() - Date.parse(rec.startedAt) > runTimeout) {
          fail(new Error(`Timed out waiting for job ${rec.id} after ${runTimeout}ms.`));
          return;
        }
      } else if (job.detach && Date.now() - Date.parse(job.createdAt) > 10_000) {
        fail(new Error(`Timed out waiting for detached launch of ${job.id}.`));
        return;
      }

      // Abort promptly if the daemon goes offline while waiting.
      const daemonState = getDaemonInfo(daemonFile);
      if (!daemonState.online) {
        fail(new Error("Host Runner daemon went offline while waiting for job."));
      }
    };

    const watcher = watch(jobsDir, () => check());
    const poll = setInterval(check, 80);
    check();
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const stateDir = process.env.AGY_STATE_DIR || join(import.meta.dir, "state");
  const jobsDir = join(stateDir, "jobs");
  const daemonFile = join(stateDir, "daemon.json");
  mkdirSync(jobsDir, { recursive: true });

  if (opts.mode === "status") {
    process.exit(handleStatus(daemonFile, opts.json));
  }
  if (opts.mode === "tail") {
    process.exit(handleTail(jobsDir, opts.targetJobId, opts.tailLines));
  }
  if (opts.mode === "cancel") {
    process.exit(await handleCancel(jobsDir, opts.targetJobId!));
  }

  let command = opts.command;
  let lane: LaneKind | undefined = opts.lane;
  if (opts.mode === "drain-gradle-stop") {
    command = existsSync(join(opts.cwd, "gradlew.bat"))
      ? ".\\gradlew.bat --stop"
      : "gradle --stop";
    lane = "gradle";
  }

  if (!command) {
    console.error(
      "Usage: bun run.ts --cmd <command> [--cwd <dir>] [--shell pwsh|powershell|cmd] [--lane gradle|host|default] [--timeout <ms>] [--detach] [--no-wait] [--json] [--quiet]\n" +
        "       bun run.ts --status [--json] | --tail [<jobId>|latest] [--lines <n>] | --cancel <jobId> | --drain-gradle-stop [--cwd <dir>]"
    );
    process.exit(2);
  }

  const { online } = getDaemonInfo(daemonFile);
  if (!online) {
    const msg =
      "Host Runner daemon is not running. Start it in your interactive desktop session via start.cmd or install-autostart.ps1.";
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      console.error(`[host-runner] ${msg}`);
    }
    process.exit(125);
  }

  const effectiveLane = lane ?? inferLane(command, opts.detach);
  const effectiveTimeout =
    opts.timeoutMs ?? (effectiveLane === "gradle" ? 600_000 : 120_000);

  const ts = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const id = `job_${ts}_${randomBytes(3).toString("hex")}`;
  const job: JobRecord = {
    id,
    title: opts.title,
    cwd: opts.cwd,
    workspaceKey: normalizeWorkspaceKey(opts.cwd),
    shell: opts.shell,
    lane: effectiveLane,
    command,
    detach: opts.detach || undefined,
    noWait: opts.noWait || undefined,
    timeoutMs: effectiveTimeout,
    status: "queued",
    createdAt: new Date().toISOString(),
  };

  if (!opts.detach && !opts.noWait) {
    touchFile(jobHeartbeatPath(jobsDir, id));
  }

  const filePath = jobJsonPath(jobsDir, id);
  writeJsonAtomic(filePath, job);

  if (opts.noWait) {
    console.log(JSON.stringify({ queued: true, id, lane: effectiveLane, file: filePath }, null, 2));
    process.exit(0);
  }

  try {
    const finalJob = await waitForJobStreaming(jobsDir, daemonFile, job, opts);
    if (opts.json) {
      finalJob.stdout = readTextSafe(jobOutLogPath(jobsDir, finalJob.id));
      finalJob.stderr = readTextSafe(jobErrLogPath(jobsDir, finalJob.id));
      console.log(JSON.stringify(finalJob, null, 2));
    } else if (finalJob.status === "detached") {
      console.log(`[host-runner] detached pid=${finalJob.pid ?? "unknown"} (${finalJob.id}).`);
    } else if (!opts.quiet && (finalJob.lane === "gradle" || finalJob.status !== "succeeded")) {
      const dur =
        finalJob.completedAt && finalJob.startedAt
          ? formatDuration(Date.parse(finalJob.completedAt) - Date.parse(finalJob.startedAt))
          : "0.0s";
      process.stderr.write(
        `[host-runner] ${finalJob.status} code=${finalJob.exitCode ?? "?"} (duration=${dur})\n`
      );
    }
    process.exit(finalJob.exitCode ?? (finalJob.status === "succeeded" ? 0 : 1));
  } catch (err: any) {
    const msg = err?.message || String(err);
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, id, error: msg }, null, 2));
    } else {
      console.error(`[host-runner] ${msg}`);
    }
    process.exit(msg.includes("offline") ? 125 : msg.includes("Interrupted") ? 130 : 124);
  }
}

void main();
