import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  AUTH_FILE,
  BRIDGE_HOME,
  GROK_EXE,
  JOBS_DIR,
  TERMINAL_STATES,
  authConfigured,
  buildGrokArgs,
  createJob,
  ensureBridgeHome,
  executableConfigured,
  isProcessRunning,
  jobDirectory,
  killProcessTree,
  normalizeRequest,
  parseGrokOutput,
  publicRequest,
  readJson,
  readStatus,
  requireUuid,
  runCaptured,
  tailFile,
  updateStatus,
  writeJson,
} from "./common.mjs";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(SERVER_DIR, "worker.mjs");

const INSTRUCTIONS = [
  "Use grok_consult for read-only second opinions and grok_start for build/test work.",
  "Always pass the active project's absolute cwd. Grok uses xhigh effort by default.",
  "After grok_start, call grok_poll until the job reaches a terminal state.",
  "Review Grok's output and independently verify its file changes and tests.",
  "Use resume_session_id only for the same project and task; never overlap writers on the same files.",
].join(" ");

function text(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function failure(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: message }] };
}

function requireReady() {
  if (!executableConfigured()) {
    throw new Error(
      "Grok executable not found at " +
        GROK_EXE +
        ". Reinstall Grok Build or set GROK_BRIDGE_GROK_EXE.",
    );
  }
  if (!authConfigured()) {
    throw new Error(
      "Grok is not authenticated. Run grok login --oauth in a local terminal, then retry.",
    );
  }
}

async function runJobSynchronously(request) {
  const job = await createJob(request);
  const args = buildGrokArgs(job.request, job.promptFile);
  await updateStatus(job.jobDir, {
    state: "running",
    startedAt: new Date().toISOString(),
    workerPid: process.pid,
  });

  let childPid = null;
  const outcome = await runCaptured(GROK_EXE, args, {
    cwd: request.cwd,
    timeoutMs: request.timeoutSeconds * 1000,
    maxBytes: 24 * 1024 * 1024,
    onSpawn(child) {
      childPid = child.pid;
      void updateStatus(job.jobDir, { grokPid: child.pid });
    },
  });
  const state = outcome.timedOut
    ? "timed_out"
    : outcome.outputLimitExceeded
      ? "failed"
      : outcome.code === 0
        ? "completed"
        : "failed";
  const parsed = parseGrokOutput(outcome.stdout);
  await fsp.writeFile(path.join(job.jobDir, "stdout.log"), outcome.stdout, "utf8");
  await fsp.writeFile(path.join(job.jobDir, "stderr.log"), outcome.stderr, "utf8");
  const result = {
    state,
    exitCode: outcome.code,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    outputLimitExceeded: outcome.outputLimitExceeded,
    output: parsed.parsed,
    rawOutput: parsed.parsed ? undefined : parsed.raw,
    stderr: outcome.stderr.trim() || undefined,
  };
  await writeJson(path.join(job.jobDir, "result.json"), result);
  await updateStatus(job.jobDir, {
    state,
    completedAt: new Date().toISOString(),
    grokPid: childPid,
    exitCode: outcome.code,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    outputLimitExceeded: outcome.outputLimitExceeded,
  });
  return {
    jobId: job.jobId,
    sessionId: request.sessionId,
    request: publicRequest(job.request),
    ...result,
  };
}

async function jobSnapshot(jobId, maxChars) {
  const jobDir = jobDirectory(jobId);
  const request = await readJson(path.join(jobDir, "request.json"));
  let status = await readStatus(jobDir);
  if (status.state === "running" && status.workerPid && !isProcessRunning(status.workerPid)) {
    status = await updateStatus(jobDir, {
      state: "orphaned",
      completedAt: new Date().toISOString(),
      error: "The bridge worker is no longer running.",
    });
  }
  const result = await readJson(path.join(jobDir, "result.json")).catch(() => null);
  return {
    jobId,
    sessionId: request.sessionId,
    request: publicRequest(request),
    status,
    result,
    stdoutTail: result
      ? undefined
      : await tailFile(path.join(jobDir, "stdout.log"), maxChars),
    stderrTail: await tailFile(path.join(jobDir, "stderr.log"), Math.min(maxChars, 8_000)),
  };
}

function createServer() {
  const server = new McpServer(
    { name: "grok-bridge", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "grok_doctor",
    {
      title: "Check Grok Bridge",
      description:
        "Check whether Grok Build, local authentication, the bridge runtime, and xhigh defaults are ready.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        await ensureBridgeHome();
        let version = null;
        if (executableConfigured()) {
          const result = await runCaptured(GROK_EXE, ["--version"], {
            timeoutMs: 10_000,
            maxBytes: 1_000_000,
          });
          version = result.stdout.trim() || result.stderr.trim() || null;
        }
        return text({
          ready: executableConfigured() && authConfigured(),
          grokExecutable: GROK_EXE,
          grokExecutablePresent: executableConfigured(),
          authConfigured: authConfigured(),
          authMethod: process.env.XAI_API_KEY
            ? "XAI_API_KEY"
            : authConfigured()
              ? "cached OAuth"
              : null,
          authFile: AUTH_FILE,
          version,
          defaultReasoningEffort: "xhigh",
          bridgeHome: BRIDGE_HOME,
          node: process.version,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "grok_consult",
    {
      title: "Consult Grok",
      description:
        "Run a synchronous, read-only Grok second opinion for planning, research, analysis, or code review. Uses xhigh reasoning by default and cannot edit files.",
      inputSchema: z.object({
        prompt: z.string().min(1).max(200_000).describe("Exact task and desired evidence or output."),
        cwd: z.string().min(1).describe("Absolute path to the active project directory."),
        role: z.enum(["general", "planner", "reviewer", "researcher"]).default("reviewer"),
        effort: z.enum(["low", "medium", "high", "xhigh"]).default("xhigh"),
        model: z.string().optional(),
        max_turns: z.number().int().min(1).max(40).default(12),
        timeout_seconds: z.number().int().min(30).max(3600).default(900),
        web_search: z.boolean().default(true),
        resume_session_id: z.string().uuid().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        requireReady();
        const request = normalizeRequest(input, {
          autonomy: "read_only",
          maxTurns: 12,
          timeoutSeconds: 900,
        });
        return text(await runJobSynchronously(request));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "grok_start",
    {
      title: "Start Grok Builder",
      description:
        "Start a durable background Grok job for implementation, debugging, testing, or review. It may edit files and run commands inside cwd. Poll the returned job_id until terminal.",
      inputSchema: z.object({
        prompt: z
          .string()
          .min(1)
          .max(200_000)
          .describe("Complete delegated task with scope and acceptance criteria."),
        cwd: z.string().min(1).describe("Absolute path to the active project directory."),
        role: z.enum(["general", "builder", "tester", "reviewer"]).default("builder"),
        effort: z.enum(["low", "medium", "high", "xhigh"]).default("xhigh"),
        model: z.string().optional(),
        max_turns: z.number().int().min(1).max(100).default(30),
        timeout_seconds: z.number().int().min(30).max(14_400).default(3600),
        web_search: z.boolean().default(true),
        resume_session_id: z.string().uuid().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        requireReady();
        const request = normalizeRequest(input, {
          autonomy: "workspace",
          maxTurns: 30,
          timeoutSeconds: 3600,
        });
        const job = await createJob(request);
        const worker = spawn(process.execPath, [WORKER_PATH, job.jobDir], {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
          env: process.env,
        });
        worker.unref();
        await updateStatus(job.jobDir, { workerPid: worker.pid });
        return text({
          jobId: job.jobId,
          sessionId: request.sessionId,
          state: "queued",
          request: publicRequest(job.request),
          next: "Call grok_poll with job_id " + job.jobId + " until state is terminal.",
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "grok_poll",
    {
      title: "Poll Grok Job",
      description:
        "Read a background Grok job's state, final result, and bounded log tails. Continue polling while state is queued or running.",
      inputSchema: z.object({
        job_id: z.string().uuid(),
        max_chars: z.number().int().min(1000).max(50_000).default(12_000),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ job_id, max_chars }) => {
      try {
        return text(await jobSnapshot(requireUuid(job_id, "job_id"), max_chars));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "grok_cancel",
    {
      title: "Cancel Grok Job",
      description: "Cancel one known Grok Bridge background job and its child process tree.",
      inputSchema: z.object({ job_id: z.string().uuid() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ job_id }) => {
      try {
        const id = requireUuid(job_id, "job_id");
        const jobDir = jobDirectory(id);
        const status = await readStatus(jobDir);
        if (TERMINAL_STATES.has(status.state)) {
          return text({ jobId: id, alreadyTerminal: true, status });
        }
        const pid = Number(status.workerPid || status.grokPid);
        const terminated = killProcessTree(pid);
        const next = await updateStatus(jobDir, {
          state: "cancelled",
          completedAt: new Date().toISOString(),
          cancelledPid: Number.isInteger(pid) ? pid : null,
        });
        return text({ jobId: id, terminated, status: next });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "grok_list",
    {
      title: "List Grok Jobs and Sessions",
      description:
        "List recent bridge jobs plus Grok's local session index, useful for resuming work across ChatGPT sessions.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      try {
        await ensureBridgeHome();
        const entries = await fsp.readdir(JOBS_DIR, { withFileTypes: true });
        const jobs = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          try {
            const jobDir = path.join(JOBS_DIR, entry.name);
            const request = await readJson(path.join(jobDir, "request.json"));
            const status = await readStatus(jobDir);
            jobs.push({
              ...publicRequest(request),
              state: status.state,
              updatedAt: status.updatedAt,
              exitCode: status.exitCode,
            });
          } catch {
            // Ignore malformed or partially created directories.
          }
        }
        jobs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

        let grokSessions = null;
        if (executableConfigured()) {
          const outcome = await runCaptured(
            GROK_EXE,
            ["sessions", "list", "--limit", String(limit)],
            {
              timeoutMs: 30_000,
              maxBytes: 4 * 1024 * 1024,
            },
          );
          grokSessions = outcome.stdout.trim() || outcome.stderr.trim() || null;
        }
        return text({ jobs: jobs.slice(0, limit), grokSessions });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "grok_export_session",
    {
      title: "Export Grok Session",
      description:
        "Export a Grok session transcript as Markdown so another ChatGPT session can inspect prior delegated work.",
      inputSchema: z.object({
        session_id: z.string().uuid(),
        max_chars: z.number().int().min(1000).max(100_000).default(30_000),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session_id, max_chars }) => {
      try {
        const id = requireUuid(session_id, "session_id");
        const outcome = await runCaptured(GROK_EXE, ["export", id], {
          timeoutMs: 60_000,
          maxBytes: 16 * 1024 * 1024,
        });
        if (outcome.code !== 0) {
          throw new Error(outcome.stderr.trim() || "grok export exited " + outcome.code);
        }
        const truncated = outcome.stdout.length > max_chars;
        return text({
          sessionId: id,
          truncatedAtStart: truncated,
          transcript: truncated ? outcome.stdout.slice(-max_chars) : outcome.stdout,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}

void serveStdio(createServer);
console.error("grok-bridge MCP server running on stdio");
