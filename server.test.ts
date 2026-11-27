import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostRunnerServer } from "./server";

const tempDirs: string[] = [];
const activeServers: Array<ReturnType<typeof createHostRunnerServer>> = [];

afterEach(() => {
  while (activeServers.length) activeServers.pop()?.stop();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Host Runner server", () => {
  test("enforces CSRF token & executes enqueued job cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-hr-test-"));
    tempDirs.push(dir);

    const proc = Bun.spawnSync(
      [
        process.execPath,
        "run",
        join(import.meta.dir, "enqueue.ts"),
        "--title",
        "Echo smoke test",
        "--cwd",
        dir,
        "--shell",
        "cmd",
        "--cmd",
        "echo HELLO_HOST_RUNNER",
      ],
      { env: { ...process.env, AGY_JOBS_DIR: dir } }
    );
    expect(proc.exitCode).toBe(0);
    const enq = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(enq.enqueued).toBe(true);

    const inst = createHostRunnerServer({ port: 0, jobsDir: dir });
    activeServers.push(inst);
    const base = `http://127.0.0.1:${inst.server.port}`;

    // 1. HTML injects token
    const htmlRes = await fetch(`${base}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).not.toContain("__AGY_UI_TOKEN__");
    expect(html).toContain(inst.uiToken);

    // 2. Unauthenticated API call is rejected with 403
    const unauth = await fetch(`${base}/api/state`);
    expect(unauth.status).toBe(403);

    // 3. Authenticated UI state lists pending job
    const headers = {
      "Content-Type": "application/json",
      "x-agy-ui-token": inst.uiToken,
      Origin: base,
    };
    const state1 = await (await fetch(`${base}/api/state`, { headers })).json();
    expect(state1.jobs.length).toBe(1);
    expect(state1.jobs[0].status).toBe("pending");

    // 4. Trigger execution and verify persisted result
    const runRes = await fetch(`${base}/api/jobs/${enq.id}/run`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(runRes.status).toBe(200);

    const deadline = Date.now() + 5000;
    let finalJob: any = null;
    while (Date.now() < deadline) {
      finalJob = JSON.parse(readFileSync(enq.file, "utf8"));
      if (finalJob.status === "succeeded" || finalJob.status === "failed") break;
      await Bun.sleep(60);
    }
    expect(finalJob?.status).toBe("succeeded");
    expect(finalJob?.exitCode).toBe(0);
    expect(finalJob?.stdout).toContain("HELLO_HOST_RUNNER");
  });
});
