import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(SERVER_DIR, "..");
const HOME_GROK_EXE = path.join(
  os.homedir(),
  ".grok",
  "bin",
  process.platform === "win32" ? "grok.exe" : "grok",
);
export const GROK_EXE =
  process.env.GROK_BRIDGE_GROK_EXE ||
  (fs.existsSync(HOME_GROK_EXE)
    ? HOME_GROK_EXE
    : process.platform === "win32"
      ? "grok.exe"
      : "grok");
export const GROK_ARG_PREFIX = (() => {
  const raw = process.env.GROK_BRIDGE_GROK_ARGS_PREFIX;
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("GROK_BRIDGE_GROK_ARGS_PREFIX must be a JSON array of strings.");
  }
  return parsed;
})();
export const BRIDGE_HOME =
  process.env.GROK_BRIDGE_HOME || path.join(os.homedir(), ".grok", "bridge");
export const JOBS_DIR = path.join(BRIDGE_HOME, "jobs");
export const AUTH_FILE = path.join(os.homedir(), ".grok", "auth.json");
export const TERMINAL_STATES = new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
  "timed_out",
  "orphaned",
]);
export const ACTIVE_STATES = new Set(["queued", "running", "continuing"]);

const CONTINUATION_STOP_REASONS = new Set(["max_tokens", "max_turn_requests"]);
const RECOVERABLE_TEXT =
  /max(?:imum)?\s+turns?\s+reached|max[_ -]?turn(?:s|_requests)?|max[_ -]?tokens?|token\s+limit|context\s+(?:window|length|limit)|too\s+many\s+tokens/i;
const BLOCKER_TEXT =
  /not authenticated|authentication|unauthorized|invalid api key|login\s+--oauth|quota|rate limit|too many requests|insufficient credits|cannot resume this session|invalid request|unexpected argument|unsupported (?:model|effort)/i;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLES = new Set(["general", "builder", "tester", "reviewer", "researcher", "planner"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const AUTONOMY_MODES = new Set(["read_only", "workspace"]);

const ROLE_RULES = {
  general:
    "Solve the requested task end to end. Use the role best suited to the work and keep scope tight.",
  builder:
    "Act as an implementation engineer. Inspect first, make focused changes, and run the most relevant checks before reporting.",
  tester:
    "Act as a test engineer. Reproduce, exercise edge cases, and report evidence. Do not change product code unless the task explicitly asks for a fix.",
  reviewer:
    "Act as an independent reviewer. Prioritize concrete correctness, security, regression, and maintainability findings. Do not edit unless explicitly asked.",
  researcher:
    "Act as a technical researcher. Gather evidence, distinguish facts from inference, and do not edit unless explicitly asked.",
  planner:
    "Act as a software architect. Inspect the actual project, identify constraints and risks, and return an executable plan without editing files.",
};

const WORKSPACE_DENIES = [
  "Bash(rm -rf *)",
  "Bash(git reset --hard*)",
  "Bash(git clean*)",
  "Bash(git push*)",
  "Bash(git commit*)",
  "Bash(gh pr create*)",
  "Bash(gh release create*)",
  "Bash(npm publish*)",
  "Bash(pnpm publish*)",
  "Bash(yarn npm publish*)",
  "Bash(vercel --prod*)",
  "Bash(wrangler deploy*)",
  "Bash(Remove-Item *-Recurse*)",
  "Bash(del /s*)",
  "Bash(rd /s*)",
  "Bash(format*)",
  "Bash(diskpart*)",
  "Bash(shutdown*)",
  "Bash(Restart-Computer*)",
];

const READ_ONLY_ALLOWS = [
  "Read",
  "Grep",
  "WebSearch",
  "WebFetch",
  "Bash(git status*)",
  "Bash(git diff*)",
  "Bash(git log*)",
  "Bash(git show*)",
  "Bash(git rev-parse*)",
  "Bash(rg *)",
  "Bash(fd *)",
  "Bash(Get-ChildItem *)",
  "Bash(Get-Content *)",
  "Bash(Select-String *)",
];

export function authConfigured() {
  return Boolean(process.env.XAI_API_KEY) || fs.existsSync(AUTH_FILE);
}

export function executableConfigured() {
  if (path.isAbsolute(GROK_EXE)) return fs.existsSync(GROK_EXE);
  const probe = spawnSync(GROK_EXE, [...GROK_ARG_PREFIX, "--version"], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 10_000,
  });
  return !probe.error && probe.status === 0;
}

function boundedInteger(value, fallback, min, max, label) {
  const candidate = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isInteger(candidate) || candidate < min || candidate > max) {
    throw new Error(label + " must be an integer between " + min + " and " + max + ".");
  }
  return candidate;
}

export function requireUuid(value, label = "id") {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new Error(label + " must be a UUID.");
  }
  return value.toLowerCase();
}

function requirePrompt(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("prompt must be a non-empty string.");
  }
  if (value.length > 200_000) {
    throw new Error("prompt is too large (maximum 200,000 characters).");
  }
  if (value.includes("\0")) {
    throw new Error("prompt may not contain NUL characters.");
  }
  return value.trim();
}

export function requireDirectory(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("cwd must be an absolute path to an existing workspace or task directory.");
  }
  if (!path.isAbsolute(value)) {
    throw new Error("cwd must be absolute so Grok cannot target an accidental directory.");
  }
  const resolved = path.resolve(value);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new Error("cwd does not exist or is not a directory: " + resolved);
  }
  if (resolved === path.parse(resolved).root) {
    throw new Error("Refusing to run Grok against a filesystem root. Choose a narrower workspace or task directory.");
  }
  if (resolved === path.resolve(os.homedir())) {
    throw new Error("Refusing to run Grok against the entire home directory. Choose a narrower workspace or task directory.");
  }
  return resolved;
}

function optionalModel(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:/-]{1,128}$/.test(value)) {
    throw new Error("model contains unsupported characters.");
  }
  return value;
}

export function normalizeRequest(input, overrides = {}) {
  const role = overrides.role || input.role || "general";
  const effort = input.effort || "xhigh";
  const autonomy = overrides.autonomy || input.autonomy || "workspace";
  if (!ROLES.has(role)) throw new Error("Unsupported role: " + role);
  if (!EFFORTS.has(effort)) throw new Error("Unsupported effort: " + effort);
  if (!AUTONOMY_MODES.has(autonomy)) {
    throw new Error("Unsupported autonomy mode: " + autonomy);
  }

  const resumeSessionId = input.resume_session_id
    ? requireUuid(input.resume_session_id, "resume_session_id")
    : null;

  return {
    prompt: requirePrompt(input.prompt),
    cwd: requireDirectory(input.cwd),
    role,
    effort,
    autonomy,
    model: optionalModel(input.model),
    maxTurns: boundedInteger(
      input.max_turns,
      overrides.maxTurns || 30,
      1,
      100,
      "max_turns",
    ),
    timeoutSeconds: boundedInteger(
      input.timeout_seconds,
      overrides.timeoutSeconds || 3600,
      30,
      86_400,
      "timeout_seconds",
    ),
    maxContinuations: boundedInteger(
      input.max_continuations,
      overrides.maxContinuations ?? 12,
      0,
      50,
      "max_continuations",
    ),
    noProgressSeconds: boundedInteger(
      input.no_progress_seconds,
      overrides.noProgressSeconds || 600,
      1,
      3_600,
      "no_progress_seconds",
    ),
    maxNoProgressAttempts: boundedInteger(
      input.max_no_progress_attempts,
      overrides.maxNoProgressAttempts || 2,
      1,
      5,
      "max_no_progress_attempts",
    ),
    webSearch: input.web_search !== false,
    resumeSessionId,
    sessionId: resumeSessionId || randomUUID(),
  };
}

export function composePrompt(request) {
  return [
    "You are Grok Build, delegated by a ChatGPT/Codex session as its " + request.role + ".",
    ROLE_RULES[request.role],
    "Work independently in the supplied project directory and keep the task's stated scope.",
    "Preserve unrelated user changes. Never commit, push, publish, deploy, create a pull request, or perform broad/destructive deletion; report those as follow-up steps instead.",
    "Inspect relevant context before acting. Run proportionate tests or checks when the role permits commands.",
    "Keep working through Grok's internal context compaction. Do not stop merely to report token use or intermediate progress.",
    "Only end normally when the delegated task is genuinely finished. End with a concise final report: outcome, files changed, checks run and results, remaining risks or blockers.",
    "",
    "<delegated_task>",
    request.prompt,
    "</delegated_task>",
  ].join("\n");
}

export function composeContinuationPrompt(request, attempt) {
  return [
    "Continue the same delegated task in this persisted Grok session.",
    "This is continuation attempt " + attempt + " after an execution boundary, not a new task.",
    "Do not restart the analysis. Inspect the current workspace and session TODO state, preserve completed work, and continue from the last unfinished step.",
    "If a previous optional tool was denied or unavailable, use permitted built-in read/search tools or another allowed approach instead of stopping or repeating the same denied call.",
    "Keep working through internal context compaction. Only end normally after satisfying the original acceptance criteria and running proportionate checks.",
    "Return the final outcome, files changed, checks and results, and any genuine blocker. Do not return token accounting or an intermediate status as the final answer.",
    "Original task remains authoritative:",
    request.prompt,
  ].join("\n");
}

export function buildGrokArgs(request, promptFile, options = {}) {
  const resume = Boolean(options.resume || request.resumeSessionId);
  const args = [
    ...GROK_ARG_PREFIX,
    "--no-auto-update",
    "--cwd",
    request.cwd,
    "--reasoning-effort",
    request.effort,
    "--no-memory",
    "--max-turns",
    String(request.maxTurns),
    "--output-format",
    "streaming-json",
  ];

  // Grok sessions are bound to their original model/agent. Re-supplying a
  // model on --resume can fail even when the name looks identical.
  if (request.model && !resume) args.push("--model", request.model);
  if (!request.webSearch) args.push("--disable-web-search");

  if (request.autonomy === "read_only") {
    args.push("--permission-mode", "dontAsk", "--sandbox", "strict");
    // Grok validates every deny prefix before starting. Keep this list limited
    // to write tools supported by the current Grok Build CLI; an unknown
    // prefix makes the whole read-only job fail before it can inspect the cwd.
    for (const deniedTool of ["Edit", "Write", "MultiEdit", "ApplyPatch"]) {
      args.push("--deny", deniedTool);
    }
    for (const rule of READ_ONLY_ALLOWS) args.push("--allow", rule);
  } else {
    args.push("--always-approve", "--sandbox", "workspace");
    for (const rule of WORKSPACE_DENIES) args.push("--deny", rule);
  }

  if (resume) {
    args.push("--resume", request.sessionId);
  } else {
    args.push("--session-id", request.sessionId);
  }
  args.push("--prompt-file", promptFile);
  return args;
}

export async function ensureBridgeHome() {
  await fsp.mkdir(JOBS_DIR, { recursive: true });
}

export function jobDirectory(jobId) {
  return path.join(JOBS_DIR, requireUuid(jobId, "job_id"));
}

export async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, "utf8"));
}

export async function writeJson(file, value) {
  const temporary = file + "." + randomUUID() + ".tmp";
  await fsp.writeFile(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(temporary, file);
      return;
    } catch (error) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(error?.code) || attempt >= 9) {
        await fsp.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function readStatus(jobDir) {
  return readJson(path.join(jobDir, "status.json"));
}

export async function updateStatus(jobDir, patch) {
  const lockFile = path.join(jobDir, "status.lock");
  let lock;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      lock = await fsp.open(lockFile, "wx");
      await lock.writeFile(String(process.pid));
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const owner = Number(await fsp.readFile(lockFile, "utf8").catch(() => "0"));
      const stat = await fsp.stat(lockFile).catch(() => null);
      if ((owner && !isProcessRunning(owner)) || (stat && Date.now() - stat.mtimeMs > 30_000)) {
        await fsp.rm(lockFile, { force: true }).catch(() => {});
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  if (!lock) throw new Error("Timed out acquiring the job status lock.");
  try {
    let current = {};
    try {
      current = await readStatus(jobDir);
    } catch {
      // A just-created job may not have a status file yet.
    }
    if (
      TERMINAL_STATES.has(current.state) &&
      patch.state &&
      patch.state !== current.state
    ) {
      return current;
    }
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await writeJson(path.join(jobDir, "status.json"), next);
    return next;
  } finally {
    await lock.close().catch(() => {});
    await fsp.rm(lockFile, { force: true }).catch(() => {});
  }
}

export async function createJob(request) {
  await ensureBridgeHome();
  const jobId = randomUUID();
  const jobDir = path.join(JOBS_DIR, jobId);
  await fsp.mkdir(jobDir, { recursive: false });
  const promptFile = path.join(jobDir, "prompt.txt");
  const createdAt = new Date().toISOString();
  const deadlineAt = new Date(Date.parse(createdAt) + request.timeoutSeconds * 1000).toISOString();
  const persisted = { ...request, jobId, createdAt, deadlineAt };
  await fsp.writeFile(promptFile, composePrompt(request), "utf8");
  await writeJson(path.join(jobDir, "request.json"), persisted);
  await writeJson(path.join(jobDir, "status.json"), {
    jobId,
    sessionId: request.sessionId,
    state: "queued",
    createdAt,
    deadlineAt,
    attemptCount: 0,
    updatedAt: createdAt,
  });
  return { jobId, jobDir, promptFile, request: persisted };
}

export function parseGrokOutput(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return { parsed: null, raw: "" };
  try {
    const single = JSON.parse(trimmed);
    if (["end", "error", "result"].includes(single?.type)) {
      return {
        parsed: { ...single, text: single.text || single.result || "", eventTypes: [single.type] },
        raw: trimmed,
      };
    }
    return { parsed: single, raw: trimmed };
  } catch {
    const events = [];
    for (const line of trimmed.split(/\r?\n/)) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // Ignore non-JSON diagnostics in a streaming log.
      }
    }
    if (events.length) {
      const terminal = [...events]
        .reverse()
        .find((event) => event?.type === "end" || event?.type === "error" || event?.type === "result");
      const textOutput = events
        .filter((event) => event?.type === "text" && typeof event.data === "string")
        .map((event) => event.data)
        .join("");
      return {
        parsed: terminal
          ? {
              ...terminal,
              text: textOutput || terminal.text || terminal.result || "",
              eventTypes: [...new Set(events.map((event) => event?.type).filter(Boolean))],
            }
          : null,
        raw: trimmed,
      };
    }
    return { parsed: null, raw: trimmed };
  }
}

export function classifyGrokOutcome(outcome, parsed, request) {
  const output = parsed?.parsed;
  const stopReason = String(output?.stopReason || output?.stop_reason || "")
    .toLowerCase()
    .replace(/[_ -]/g, "");
  const diagnostic = [
    outcome.stderr,
    output?.message,
    ...(output?.errors || []).map((error) =>
      typeof error === "string" ? error : JSON.stringify(error),
    ),
  ]
    .filter(Boolean)
    .join("\n");

  if (outcome.totalTimedOut) {
    return { state: "timed_out", reason: "The logical job reached its total deadline." };
  }
  if (outcome.noProgressTimedOut) {
    return {
      state: "continue",
      reason: "No Grok events were emitted before the progress watchdog expired.",
      noProgress: true,
    };
  }
  if (outcome.outputLimitExceeded) {
    return { state: "failed", reason: "Grok exceeded the per-attempt output limit." };
  }
  if (
    stopReason === "endturn" ||
    (output?.type === "result" && output?.subtype === "success" && output?.is_error !== true)
  ) {
    return { state: "completed", reason: "Grok emitted a normal final end_turn." };
  }
  if (stopReason === "refusal" || BLOCKER_TEXT.test(diagnostic)) {
    return {
      state: "blocked",
      reason: diagnostic.trim().slice(-4_000) || "Grok reported a non-recoverable blocker.",
    };
  }
  const reachedConfiguredTurns =
    stopReason === "cancelled" &&
    Number.isFinite(Number(output?.num_turns)) &&
    Number(output.num_turns) >= request.maxTurns;
  if (
    /^(?:maxtokens|maxturnrequests|contextwindow|contextlength|contextlengthexceeded|contextlimit|tokenlimit)$/.test(
      stopReason,
    ) ||
    CONTINUATION_STOP_REASONS.has(
      stopReason === "maxtokens"
        ? "max_tokens"
        : stopReason === "maxturnrequests"
          ? "max_turn_requests"
          : stopReason,
    ) ||
    RECOVERABLE_TEXT.test(diagnostic) ||
    reachedConfiguredTurns
  ) {
    return {
      state: "continue",
      reason: "Grok reached a recoverable turn, token, or context boundary.",
    };
  }
  if (!output) {
    return {
      state: "failed",
      reason: diagnostic.trim().slice(-4_000) || "Grok produced no parseable terminal event.",
    };
  }
  if (stopReason === "cancelled") {
    return {
      state: "continue",
      reason:
        "Grok stopped before a final result without a non-recoverable blocker; resume the same session and continue with permitted tools.",
    };
  }
  if (outcome.code !== 0) {
    return {
      state: "failed",
      reason: diagnostic.trim().slice(-4_000) || "Grok exited with code " + outcome.code + ".",
    };
  }
  return { state: "continue", reason: "Grok exited without an explicit normal final stop." };
}

export async function tailFile(file, maxChars = 12_000) {
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat) return "";
  const maxBytes = Math.max(1024, Math.min(maxChars * 4, 2_000_000));
  const start = Math.max(0, stat.size - maxBytes);
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(stat.size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } finally {
    await handle.close();
  }
}

export function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return result.status === 0;
  }
  let target = -pid;
  try {
    process.kill(target, "SIGTERM");
  } catch {
    try {
      target = pid;
      process.kill(pid, "SIGTERM");
    } catch {
      return false;
    }
  }
  const escalation = setTimeout(() => {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // The process tree already exited after SIGTERM.
    }
  }, 2_000);
  escalation.unref?.();
  return true;
}

export function runCaptured(command, args, options = {}) {
  const timeoutMs = options.timeoutMs || 60_000;
  const maxBytes = options.maxBytes || 16 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdout = [];
    const stderr = [];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    options.onSpawn?.(child);

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    const collect = (target, chunk, stream) => {
      const bytes = chunk.length;
      if (stream === "stdout") stdoutBytes += bytes;
      else stderrBytes += bytes;
      if (stdoutBytes + stderrBytes <= maxBytes) {
        target.push(chunk);
      } else if (!outputLimitExceeded) {
        outputLimitExceeded = true;
        killProcessTree(child.pid);
      }
    };

    child.stdout.on("data", (chunk) => collect(stdout, chunk, "stdout"));
    child.stderr.on("data", (chunk) => collect(stderr, chunk, "stderr"));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        pid: child.pid,
        code,
        signal,
        timedOut,
        outputLimitExceeded,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

export function publicRequest(request) {
  return {
    jobId: request.jobId,
    sessionId: request.sessionId,
    cwd: request.cwd,
    role: request.role,
    effort: request.effort,
    autonomy: request.autonomy,
    model: request.model,
    maxTurns: request.maxTurns,
    timeoutSeconds: request.timeoutSeconds,
    maxContinuations: request.maxContinuations,
    noProgressSeconds: request.noProgressSeconds,
    maxNoProgressAttempts: request.maxNoProgressAttempts,
    webSearch: request.webSearch,
    resumeSessionId: request.resumeSessionId,
    createdAt: request.createdAt,
    deadlineAt: request.deadlineAt,
  };
}
