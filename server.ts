import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type ShellKind = "pwsh" | "powershell" | "cmd";
export type JobStatus = "pending" | "running" | "succeeded" | "failed" | "dismissed";

export interface JobRecord {
  id: string;
  title: string;
  reason?: string;
  cwd: string;
  shell: ShellKind;
  command: string;
  project?: string;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
}

export interface ServerOptions {
  port?: number;
  host?: string;
  jobsDir?: string;
  publicHtml?: string;
}

export function createHostRunnerServer(opts: ServerOptions = {}) {
  const rootDir = import.meta.dir;
  const jobsDir = opts.jobsDir ?? process.env.AGY_JOBS_DIR ?? join(rootDir, "state", "jobs");
  const publicHtml = opts.publicHtml ?? join(rootDir, "public", "index.html");
  const port = opts.port ?? Number(process.env.AGY_DASHBOARD_PORT ?? 18765);
  const host = opts.host ?? "127.0.0.1";

  mkdirSync(jobsDir, { recursive: true });

  // Ephemeral CSRF token injected only into the served HTML document so only
  // interactive clicks inside the local browser UI can trigger execution.
  const uiToken = randomBytes(24).toString("hex");
  const runningProcs = new Map<string, ReturnType<typeof Bun.spawn>>();
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const enc = new TextEncoder();

  function broadcast(event: string, payload: unknown): void {
    const frame = enc.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    for (const ctrl of sseClients) {
      try {
        ctrl.enqueue(frame);
      } catch {
        sseClients.delete(ctrl);
      }
    }
  }

  function jobPath(id: string): string {
    const safe = id.replace(/[^a-zA-Z0-9._-]/g, "");
    return join(jobsDir, `${safe}.json`);
  }

  function readJob(id: string): JobRecord | null {
    const p = jobPath(id);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, "utf8")) as JobRecord;
    } catch {
      return null;
    }
  }

  function saveJob(job: JobRecord): void {
    const p = jobPath(job.id);
    const tmp = `${p}.tmp`;
    const text = JSON.stringify(job, null, 2) + "\n";
    writeFileSync(tmp, text, "utf8");
    writeFileSync(p, text, "utf8");
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }

  function listJobs(): JobRecord[] {
    if (!existsSync(jobsDir)) return [];
    const items: JobRecord[] = [];
    for (const name of readdirSync(jobsDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const j = JSON.parse(readFileSync(join(jobsDir, name), "utf8")) as JobRecord;
        if (j && j.id) items.push(j);
      } catch {}
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items;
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

  async function executeJob(job: JobRecord): Promise<void> {
    if (runningProcs.has(job.id)) return;
    job.status = "running";
    job.startedAt = new Date().toISOString();
    job.completedAt = undefined;
    job.exitCode = null;
    job.stdout = "";
    job.stderr = "";
    saveJob(job);
    broadcast("job", job);

    const argv = buildShellArgs(job.shell, job.command);
    const cwd = existsSync(job.cwd) ? job.cwd : rootDir;

    let lastFlush = 0;
    const maybeSave = (force = false) => {
      const now = Date.now();
      if (force || now - lastFlush >= 150) {
        lastFlush = now;
        saveJob(job);
        broadcast("job", job);
      }
    };

    try {
      const proc = Bun.spawn(argv, {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      });
      runningProcs.set(job.id, proc);

      await Promise.all([
        pumpStream(proc.stdout, (chunk) => {
          job.stdout += chunk;
          maybeSave(false);
        }),
        pumpStream(proc.stderr, (chunk) => {
          job.stderr += chunk;
          maybeSave(false);
        }),
      ]);

      const code = await proc.exited;
      runningProcs.delete(job.id);
      job.exitCode = code;
      job.status = code === 0 ? "succeeded" : "failed";
      job.completedAt = new Date().toISOString();
      maybeSave(true);
    } catch (err: any) {
      runningProcs.delete(job.id);
      job.stderr += `\n[Spawn Error] ${err?.message || String(err)}\n`;
      job.exitCode = -1;
      job.status = "failed";
      job.completedAt = new Date().toISOString();
      maybeSave(true);
    }
  }

  let watchTimer: ReturnType<typeof setTimeout> | null = null;
  const fsWatcher = watch(jobsDir, () => {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      broadcast("sync", { jobs: listJobs() });
    }, 100);
  });

  function checkAuth(req: Request, actualPort: number): boolean {
    const tok = req.headers.get("x-agy-ui-token");
    if (tok !== uiToken) return false;
    const origin = req.headers.get("origin");
    if (
      origin &&
      origin !== `http://${host}:${actualPort}` &&
      origin !== `http://localhost:${actualPort}`
    ) {
      return false;
    }
    return true;
  }

  function jsonResp(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = readFileSync(publicHtml, "utf8").replace("__AGY_UI_TOKEN__", uiToken);
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/api/events") {
        if (url.searchParams.get("token") !== uiToken) {
          return jsonResp({ error: "Unauthorized" }, 403);
        }
        let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrlRef = ctrl;
            sseClients.add(ctrl);
            ctrl.enqueue(
              enc.encode(`event: init\ndata: ${JSON.stringify({ jobs: listJobs() })}\n\n`)
            );
          },
          cancel() {
            if (ctrlRef) sseClients.delete(ctrlRef);
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          },
        });
      }

      if (!checkAuth(req, server.port)) {
        return jsonResp({ error: "Forbidden" }, 403);
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        return jsonResp({ jobs: listJobs() });
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/jobs/") &&
        url.pathname.endsWith("/run")
      ) {
        const id = url.pathname.split("/")[3];
        const job = readJob(id);
        if (!job) return jsonResp({ error: "Job not found" }, 404);
        const body = await req.json().catch(() => ({}));
        if (typeof body.command === "string" && body.command.trim()) {
          job.command = body.command;
        }
        void executeJob(job);
        return jsonResp({ ok: true, id: job.id });
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/jobs/") &&
        url.pathname.endsWith("/kill")
      ) {
        const id = url.pathname.split("/")[3];
        const proc = runningProcs.get(id);
        if (proc) {
          try {
            proc.kill();
          } catch {}
        }
        return jsonResp({ ok: true });
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/jobs/") &&
        url.pathname.endsWith("/dismiss")
      ) {
        const id = url.pathname.split("/")[3];
        const job = readJob(id);
        if (!job) return jsonResp({ error: "Job not found" }, 404);
        job.status = "dismissed";
        job.completedAt = new Date().toISOString();
        saveJob(job);
        broadcast("job", job);
        return jsonResp({ ok: true });
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/jobs/")) {
        const id = url.pathname.split("/")[3];
        const p = jobPath(id);
        if (existsSync(p)) rmSync(p, { force: true });
        broadcast("sync", { jobs: listJobs() });
        return jsonResp({ ok: true });
      }

      return jsonResp({ error: "Not Found" }, 404);
    },
  });

  const pingInterval = setInterval(() => {
    broadcast("ping", { t: Date.now() });
  }, 15000);

  return {
    server,
    uiToken,
    jobsDir,
    stop() {
      clearInterval(pingInterval);
      if (watchTimer) clearTimeout(watchTimer);
      fsWatcher.close();
      for (const proc of runningProcs.values()) {
        try {
          proc.kill();
        } catch {}
      }
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const inst = createHostRunnerServer();
  console.log(`Host Runner listening at http://${inst.server.hostname}:${inst.server.port}`);
  if (process.argv.includes("--open")) {
    Bun.spawn(
      ["cmd.exe", "/c", "start", "", `http://${inst.server.hostname}:${inst.server.port}`],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" }
    );
  }
}
