import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  AUTH_FILE,
  ACTIVE_STATES,
  BRIDGE_HOME,
  GROK_ARG_PREFIX,
  GROK_EXE,
  JOBS_DIR,
  TERMINAL_STATES,
  authConfigured,
  createJob,
  ensureBridgeHome,
  executableConfigured,
  isProcessRunning,
  jobDirectory,
  killProcessTree,
  normalizeRequest,
  publicRequest,
  readJson,
  readStatus,
  requireUuid,
  runCaptured,
  tailFile,
  updateStatus,
  writeJson,
} from "./common.mjs";
import { runLogicalJob } from "./runner.mjs";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(SERVER_DIR, "worker.mjs");

const INSTRUCTIONS = [
  "Use grok_start for every substantial task that must finish; grok_consult is only for quick synchronous read-only advice.",
  "Always pass a safe absolute workspace directory; it may be a repository or a non-repository task directory. Grok uses xhigh effort by default.",
  "After grok_start, call grok_poll until the logical job reaches completed or an actionable terminal blocker. Turn, token, and context boundaries are continued automatically.",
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

async function jobSnapshot(jobId, maxChars) {
  const jobDir = jobDirectory(jobId);
  const request = await readJson(path.join(jobDir, "request.json"));
  let status = await readStatus(jobDir);
  if (ACTIVE_STATES.has(status.state) && status.workerPid && !isProcessRunning(status.workerPid)) {
    const persistedPid = Number(
      await fsp.readFile(path.join(jobDir, "grok.pid"), "utf8").catch(() => "0"),
    );
    killProcessTree(Number(status.grokPid) || persistedPid);
    const reason = "The bridge worker exited before writing a terminal result; its Grok process was terminated.";
    status = await updateStatus(jobDir, {
      state: "orphaned",
      completedAt: new Date().toISOString(),
      error: reason,
      reason,
    });
    if (status.state === "orphaned") {
      await writeJson(path.join(jobDir, "result.json"), {
        state: "orphaned",
        reason,
        request: publicRequest(request),
      });
    }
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
    { name: "grok-bridge", version: "0.2.0" },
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
          const result = await runCaptured(GROK_EXE, [...GROK_ARG_PREFIX, "--version"], {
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
        "Run a quick synchronous, read-only Grok consultation with automatic continuation boundaries. Use durable grok_start for substantial work that must survive client or context restarts.",
      inputSchema: z.object({
        prompt: z.string().min(1).max(200_000).describe("Exact task and desired evidence or output."),
        cwd: z.string().min(1).describe("Absolute path to a safe repository or standalone task workspace."),
        role: z.enum(["general", "planner", "reviewer", "researcher"]).default("reviewer"),
        effort: z.enum(["low", "medium", "high", "xhigh"]).default("xhigh"),
        model: z.string().optional(),
        max_turns: z.number().int().min(1).max(40).default(12),
        timeout_seconds: z.number().int().min(30).max(3600).default(900),
        max_continuations: z.number().int().min(0).max(10).default(2),
        no_progress_seconds: z.number().int().min(1).max(1800).default(300),
        max_no_progress_attempts: z.number().int().min(1).max(3).default(1),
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
          maxContinuations: 2,
          noProgressSeconds: 300,
          maxNoProgressAttempts: 1,
        });
        const job = await createJob(request);
        const result = await runLogicalJob(job.jobDir, { workerPid: process.pid });
        return text({
          jobId: job.jobId,
          sessionId: request.sessionId,
          request: publicRequest(job.request),
          ...result,
        });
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
        "Start one durable logical Grok job for any substantial local task. It automatically resumes turn/token/context boundaries, persists every attempt, and may edit or run commands inside cwd. Poll until completed or an actionable terminal blocker.",
      inputSchema: z.object({
        prompt: z
          .string()
          .min(1)
          .max(200_000)
          .describe("Complete delegated task with scope and acceptance criteria."),
        cwd: z.string().min(1).describe("Absolute path to a safe repository or standalone task workspace."),
        role: z
          .enum(["general", "builder", "tester", "reviewer", "researcher", "planner"])
          .default("builder"),
        access: z.enum(["workspace", "read_only"]).default("workspace"),
        effort: z.enum(["low", "medium", "high", "xhigh"]).default("xhigh"),
        model: z.string().optional(),
        max_turns: z.number().int().min(1).max(100).default(30),
        timeout_seconds: z.number().int().min(30).max(86_400).default(14_400),
        max_continuations: z.number().int().min(0).max(50).default(12),
        no_progress_seconds: z.number().int().min(1).max(3600).default(600),
        max_no_progress_attempts: z.number().int().min(1).max(5).default(2),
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
          autonomy: input.access === "read_only" ? "read_only" : "workspace",
          maxTurns: 30,
          timeoutSeconds: 14_400,
          maxContinuations: 12,
          noProgressSeconds: 600,
          maxNoProgressAttempts: 2,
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
        "Read a durable Grok logical job's attempt/continuation state, bounded progress tails, and final result. Continue polling while queued, running, or continuing.",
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
        const persistedPid = Number(
          await fsp.readFile(path.join(jobDir, "grok.pid"), "utf8").catch(() => "0"),
        );
        const grokPid = Number(status.grokPid) || persistedPid;
        const workerPid = Number(status.workerPid);
        const reason = "Cancelled by the calling Codex/ChatGPT session.";
        const next = await updateStatus(jobDir, {
          state: "cancelled",
          completedAt: new Date().toISOString(),
          cancelledPid: Number.isInteger(grokPid) ? grokPid : workerPid,
          reason,
        });
        if (next.state !== "cancelled") {
          return text({ jobId: id, alreadyTerminal: true, status: next });
        }
        const grokTerminated = killProcessTree(grokPid);
        const workerTerminated = workerPid === grokPid ? false : killProcessTree(workerPid);
        const terminated = grokTerminated || workerTerminated;
        await writeJson(path.join(jobDir, "result.json"), {
          state: "cancelled",
          reason,
          terminated,
          request: publicRequest(await readJson(path.join(jobDir, "request.json"))),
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
            [...GROK_ARG_PREFIX, "sessions", "list", "--limit", String(limit)],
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
        const outcome = await runCaptured(GROK_EXE, [...GROK_ARG_PREFIX, "export", id], {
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
