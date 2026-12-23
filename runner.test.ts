import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostRunnerDaemon } from "./daemon";

const tempDirs: string[] = [];
const activeDaemons: Array<ReturnType<typeof createHostRunnerDaemon>> = [];

afterEach(() => {
  while (activeDaemons.length) activeDaemons.pop()?.stop();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "agy-hr-test-"));
  tempDirs.push(dir);
  return { dir, stateDir: join(dir, "state") };
}

async function runCli(args: string[], stateDir: string) {
  const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "run.ts"), ...args], {
    env: { ...process.env, AGY_STATE_DIR: stateDir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("headless Host Runner daemon & scheduler", () => {
  test("executes command end-to-end with streaming output", async () => {
    const { dir, stateDir } = makeTempEnv();
    const daemon = createHostRunnerDaemon({ stateDir, pollIntervalMs: 50 });
    activeDaemons.push(daemon);

    const res = await runCli(
      ["--cwd", dir, "--shell", "cmd", "--cmd", "echo LINE_ONE && echo LINE_TWO"],
      stateDir
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("LINE_ONE");
    expect(res.stdout).toContain("LINE_TWO");
  });

  test("returns exit code 125 immediately when daemon is offline", async () => {
    const { dir, stateDir } = makeTempEnv();

    const res = await runCli(["--cwd", dir, "--shell", "cmd", "--cmd", "echo OFFLINE"], stateDir);
    expect(res.exitCode).toBe(125);
    expect(res.stderr).toContain("not running");
  });

  test("supports detached mode without blocking", async () => {
    const { dir, stateDir } = makeTempEnv();
    const daemon = createHostRunnerDaemon({ stateDir, pollIntervalMs: 50 });
    activeDaemons.push(daemon);

    const res = await runCli(
      ["--cwd", dir, "--shell", "cmd", "--detach", "--json", "--cmd", "echo DETACHED_OK"],
      stateDir
    );
    expect(res.exitCode).toBe(0);
    const job = JSON.parse(res.stdout);
    expect(job.status).toBe("detached");
    expect(job.lane).toBe("host");
    expect(typeof job.pid).toBe("number");
  });

  test("enforces command timeout with exit code 124 and cleans up process tree", async () => {
    const { dir, stateDir } = makeTempEnv();
    const daemon = createHostRunnerDaemon({ stateDir, pollIntervalMs: 50 });
    activeDaemons.push(daemon);

    const res = await runCli(
      ["--cwd", dir, "--shell", "pwsh", "--timeout", "400", "--cmd", "Start-Sleep -Seconds 5"],
      stateDir
    );
    expect(res.exitCode).toBe(124);
    expect(res.stderr).toContain("Timeout");
  });

  test("serializes gradle lane across different worktrees and announces queue status", async () => {
    const { dir, stateDir } = makeTempEnv();
    const wt1 = join(dir, "wt1");
    const wt2 = join(dir, "wt2");
    mkdirSync(wt1);
    mkdirSync(wt2);

    const daemon = createHostRunnerDaemon({
      stateDir,
      pollIntervalMs: 40,
      gradleConcurrency: 1,
    });
    activeDaemons.push(daemon);

    const p1 = runCli(
      [
        "--cwd",
        wt1,
        "--lane",
        "gradle",
        "--shell",
        "pwsh",
        "--cmd",
        "Write-Output 'START_1'; Start-Sleep -Milliseconds 650; Write-Output 'END_1'",
      ],
      stateDir
    );

    await Bun.sleep(150);

    const p2 = runCli(
      [
        "--cwd",
        wt2,
        "--lane",
        "gradle",
        "--shell",
        "pwsh",
        "--cmd",
        "Write-Output 'START_2'",
      ],
      stateDir
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(r1.stdout).toContain("END_1");
    expect(r2.stdout).toContain("START_2");
    expect(r2.stderr).toContain("queued #1");
    expect(r2.stderr).toContain("lane=gradle");
  });

  test("enforces workspace mutex lock on same cwd even in default lane", async () => {
    const { dir, stateDir } = makeTempEnv();
    const daemon = createHostRunnerDaemon({
      stateDir,
      pollIntervalMs: 40,
      defaultConcurrency: 4,
    });
    activeDaemons.push(daemon);

    const p1 = runCli(
      [
        "--cwd",
        dir,
        "--lane",
        "default",
        "--shell",
        "pwsh",
        "--cmd",
        "Start-Sleep -Milliseconds 500; Write-Output 'WS_FIRST'",
      ],
      stateDir
    );

    await Bun.sleep(120);

    const p2 = runCli(
      ["--cwd", dir, "--lane", "default", "--shell", "pwsh", "--cmd", "Write-Output 'WS_SECOND'"],
      stateDir
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(r2.stderr).toContain("waiting for workspace");
  });

  test("supports --status, --tail, and --cancel lifecycle commands", async () => {
    const { dir, stateDir } = makeTempEnv();
    const daemon = createHostRunnerDaemon({ stateDir, pollIntervalMs: 40 });
    activeDaemons.push(daemon);

    const bg = Bun.spawn(
      [
        process.execPath,
        "run",
        join(import.meta.dir, "run.ts"),
        "--cwd",
        dir,
        "--lane",
        "gradle",
        "--shell",
        "pwsh",
        "--cmd",
        "Write-Output 'ALIVE_MARKER'; Start-Sleep -Seconds 10",
      ],
      {
        env: { ...process.env, AGY_STATE_DIR: stateDir },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }
    );

    await Bun.sleep(500);

    const statusRes = await runCli(["--status", "--json"], stateDir);
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.online).toBe(true);
    expect(statusJson.daemon.runningJobs.length).toBe(1);
    const runningId = statusJson.daemon.runningJobs[0].id as string;

    const tailRes = await runCli(["--tail", runningId], stateDir);
    expect(tailRes.exitCode).toBe(0);
    expect(tailRes.stdout).toContain("ALIVE_MARKER");

    const cancelRes = await runCli(["--cancel", runningId], stateDir);
    expect(cancelRes.exitCode).toBe(0);
    expect(cancelRes.stdout).toContain("cancelled");

    const bgExit = await bg.exited;
    expect(bgExit).toBe(130);
  });

  test("auto-cancels orphaned job when sync client disappears (heartbeat lost)", async () => {
    const { dir, stateDir } = makeTempEnv();
    const daemon = createHostRunnerDaemon({
      stateDir,
      pollIntervalMs: 40,
      clientHeartbeatTimeoutMs: 600,
    });
    activeDaemons.push(daemon);

    const client = Bun.spawn(
      [
        process.execPath,
        "run",
        join(import.meta.dir, "run.ts"),
        "--cwd",
        dir,
        "--lane",
        "gradle",
        "--shell",
        "pwsh",
        "--cmd",
        "Start-Sleep -Seconds 15",
      ],
      {
        env: { ...process.env, AGY_STATE_DIR: stateDir },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }
    );

    await Bun.sleep(450);
    // Simulate hard-kill of client without SIGINT cleanup.
    client.kill(9);
    await client.exited;

    // Wait for heartbeat timeout + process tree kill.
    await Bun.sleep(1100);

    const statusRes = await runCli(["--status", "--json"], stateDir);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.daemon.runningJobs.length).toBe(0);
    expect(statusJson.daemon.lanes.gradle.active).toBe(0);
  });
});
