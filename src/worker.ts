import { SchedulerClient } from "./client.js";
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ScheduledJob } from "./types.js";
import { boundReceipt, ExecutionFailure, type ExecutionResult } from "./outcome.js";
import { writePrivateJson, writePrivateText } from "./watchdog-health.js";

const GUARD = fileURLToPath(new URL("./worker-guard.ts", import.meta.url));
const RUN_TIMEOUT_MS = 10 * 60_000; // Below the job lock's 30-minute stale threshold.

export interface ProcessResult {
  code: number;
  killed: boolean;
  stdout: string;
  stderr: string;
}

/** One process group per run: timeout and service shutdown also stop descendants. */
export async function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs: number; outputDir?: string },
): Promise<ProcessResult> {
  const files: number[] = [];
  try {
    if (options.outputDir) {
      files.push(openSync(join(options.outputDir, "stdout.log"), "w", 0o600));
      files.push(openSync(join(options.outputDir, "stderr.log"), "w", 0o600));
    }
    return await new Promise((resolveResult, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        detached: process.platform !== "win32",
        stdio: ["pipe", files[0] ?? "pipe", files[1] ?? "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let killed = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killGroup = (signal: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          if (process.platform === "win32") child.kill(signal);
          else process.kill(-child.pid, signal);
        } catch { /* already exited */ }
      };
      const stop = () => {
        if (killed) return;
        killed = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => killGroup("SIGKILL"), 5_000);
        killTimer.unref();
      };
      const timeout = setTimeout(stop, options.timeoutMs);
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      const cleanup = () => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        // A completed run must not leave descendants behind, even on success.
        killGroup("SIGKILL");
        process.removeListener("SIGTERM", stop);
        process.removeListener("SIGINT", stop);
      };
      child.stdout?.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-16_384); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-16_384); });
      child.once("exit", cleanup);
      child.once("error", (error) => { cleanup(); reject(error); });
      child.once("close", (code) => {
        cleanup();
        resolveResult({ code: code ?? 128, killed, stdout, stderr });
      });
      child.stdin?.on("error", () => { /* EPIPE: exit status is authoritative. */ });
      child.stdin?.end(options.input ?? "");
    });
  } finally {
    for (const fd of files) closeSync(fd);
  }
}

export interface PromptExecutorOptions {
  resultsDir: string;
  piCommand?: string;
  timeoutMs?: number;
  processRunner?: typeof runProcess;
}

function readWorkerArtifact(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const limit = 16_384;
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid worker artifact");
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset > limit) throw new Error("Oversized worker artifact");
    return JSON.parse(bytes.toString("utf8", 0, offset));
  } finally { closeSync(fd); }
}

export function workerRecordedError(directory: string, runId: string, jobId: string): boolean {
  return ["execution-error.json", "result.json"].some((name) => {
    try {
      const result = readWorkerArtifact(join(directory, name)) as { runId?: unknown; jobId?: unknown; status?: unknown } | null;
      return result?.runId === runId && result.jobId === jobId && result.status === "error";
    } catch { return false; }
  });
}

export function readPromptReceipt(directory: string, runId: string, jobId: string): ExecutionResult {
  try {
    const receipt = readWorkerArtifact(join(directory, "application.json"));
    return { receipt, receiptInvalid: !boundReceipt(receipt, runId, jobId) };
  } catch (error) {
    return { receiptInvalid: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
}

export function createPromptExecutor(options: PromptExecutorOptions) {
  return async (body: string, job: ScheduledJob, runId: string): Promise<ExecutionResult> => {
    const directory = join(options.resultsDir, runId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const env = { ...process.env };
    delete env["PI_SESSION_ID"];
    delete env["PI_SESSION_FILE"];
    env["PI_SCHEDULE_WORKER_CHILD"] = "1";
    env["PI_SCHEDULE_WORKER_TIER"] = job.tier;
    env["PI_SCHEDULE_RUN_ID"] = runId;
    env["PI_SCHEDULE_JOB_ID"] = job.id;
    env["PI_SCHEDULE_RECEIPT_PATH"] = join(directory, "application.json");
    const metadata = { runId, jobId: job.id, cwd: job.executionCwd, target: "background", startedAt: new Date().toISOString() };
    const resultFile = join(directory, "result.json");
    const record = (data: Record<string, unknown>) => writeFileSync(resultFile, JSON.stringify({ ...metadata, ...data }, null, 2) + "\n", { mode: 0o600 });
    record({ status: "running" });
    let processExit: ExecutionResult["processExit"];
    const readOutcome = (): ExecutionResult => ({ ...readPromptReceipt(directory, runId, job.id), processExit });
    try {
      const result = await (options.processRunner ?? runProcess)(options.piCommand ?? process.env["PI_SCHEDULE_PI"] ?? "pi", [
        "--print", "--session-dir", join(directory, "sessions"), "--extension", GUARD,
      ], {
        cwd: job.executionCwd!, env, input: body,
        timeoutMs: options.timeoutMs ?? RUN_TIMEOUT_MS, outputDir: directory,
      });
      processExit = { code: result.code, killed: result.killed };
      if (result.code !== 0 || result.killed) throw new Error(`Headless Pi exit=${result.code} killed=${result.killed}; logs: ${directory}`);
      record({ status: "completed", endedAt: new Date().toISOString(), exitCode: result.code });
      return { detail: "background execution completed", ...readOutcome() };
    } catch (error) {
      const outcome = readOutcome();
      try { writePrivateJson(join(directory, "execution-error.json"), { runId, jobId: job.id, status: "error" }); }
      catch { console.error("[pi-schedule] Could not persist worker error marker"); }
      try { writePrivateJson(resultFile, { runId, jobId: job.id, status: "error", startedAt: metadata.startedAt, endedAt: new Date().toISOString() }); }
      catch { console.error("[pi-schedule] Could not persist worker error result"); }
      try { writePrivateText(join(directory, "error.log"), `${String(error)}\n`); }
      catch { console.error("[pi-schedule] Could not persist worker diagnostics"); }
      throw new ExecutionFailure(String(error), outcome);
    }
  };
}

export interface WorkerOptions {
  home?: string;
  projects?: string[];
  jobId?: string;
}

/** Compatibility CLI trigger. It never scans legacy files or executes jobs itself. */
export async function runWorker(options: WorkerOptions = {}): Promise<unknown> {
  if (options.projects?.length) throw new Error("Project file discovery was retired. Register explicit project jobs with the dispatcher; migration is a separate operation.");
  const client = new SchedulerClient(options.home);
  if (options.jobId) return client.runNow(options.jobId, process.cwd());
  return client.control.request({ op: "scan" });
}

export function parseWorkerArgs(args: string[]): { projects: string[]; jobId?: string } {
  const result: { projects: string[]; jobId?: string } = { projects: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    if (arg === "--project") result.projects.push(resolve(value));
    else if (arg === "--job") result.jobId = value;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const results = await runWorker(parseWorkerArgs(process.argv.slice(2)));
    console.log(JSON.stringify(results));
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
