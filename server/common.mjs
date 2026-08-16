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
export const BRIDGE_HOME =
  process.env.GROK_BRIDGE_HOME || path.join(os.homedir(), ".grok", "bridge");
export const JOBS_DIR = path.join(BRIDGE_HOME, "jobs");
export const AUTH_FILE = path.join(os.homedir(), ".grok", "auth.json");
export const TERMINAL_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "orphaned",
]);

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
  const probe = spawnSync(GROK_EXE, ["--version"], {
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
    throw new Error("cwd must be an absolute path to an existing project directory.");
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
    throw new Error("Refusing to run Grok against a filesystem root. Choose a project directory.");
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
      14_400,
      "timeout_seconds",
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
    "End with a concise report: outcome, files changed, checks run and results, remaining risks or blockers.",
    "",
    "<delegated_task>",
    request.prompt,
    "</delegated_task>",
  ].join("\n");
}

export function buildGrokArgs(request, promptFile) {
  const args = [
    "--no-auto-update",
    "--cwd",
    request.cwd,
    "--reasoning-effort",
    request.effort,
    "--no-memory",
    "--max-turns",
    String(request.maxTurns),
    "--output-format",
    "json",
  ];

  if (request.model) args.push("--model", request.model);
  if (!request.webSearch) args.push("--disable-web-search");

  if (request.autonomy === "read_only") {
    args.push("--permission-mode", "dontAsk", "--sandbox", "strict", "--deny", "Edit");
    for (const rule of READ_ONLY_ALLOWS) args.push("--allow", rule);
  } else {
    args.push("--always-approve", "--sandbox", "workspace");
    for (const rule of WORKSPACE_DENIES) args.push("--deny", rule);
  }

  if (request.resumeSessionId) {
    args.push("--resume", request.resumeSessionId);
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
  await fsp.writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

export async function readStatus(jobDir) {
  return readJson(path.join(jobDir, "status.json"));
}

export async function updateStatus(jobDir, patch) {
  let current = {};
  try {
    current = await readStatus(jobDir);
  } catch {
    // A just-created job may not have a status file yet.
  }
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  await writeJson(path.join(jobDir, "status.json"), next);
  return next;
}

export async function createJob(request) {
  await ensureBridgeHome();
  const jobId = randomUUID();
  const jobDir = path.join(JOBS_DIR, jobId);
  await fsp.mkdir(jobDir, { recursive: false });
  const promptFile = path.join(jobDir, "prompt.txt");
  const createdAt = new Date().toISOString();
  const persisted = { ...request, jobId, createdAt };
  await fsp.writeFile(promptFile, composePrompt(request), "utf8");
  await writeJson(path.join(jobDir, "request.json"), persisted);
  await writeJson(path.join(jobDir, "status.json"), {
    jobId,
    sessionId: request.sessionId,
    state: "queued",
    createdAt,
    updatedAt: createdAt,
  });
  return { jobId, jobDir, promptFile, request: persisted };
}

export function parseGrokOutput(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return { parsed: null, raw: "" };
  try {
    return { parsed: JSON.parse(trimmed), raw: trimmed };
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        return { parsed: JSON.parse(line), raw: trimmed };
      } catch {
        // Keep searching for a final JSON line.
      }
    }
    return { parsed: null, raw: trimmed };
  }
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
  try {
    process.kill(-pid, "SIGTERM");
    return true;
  } catch {
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }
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
    webSearch: request.webSearch,
    resumeSessionId: request.resumeSessionId,
    createdAt: request.createdAt,
  };
}
