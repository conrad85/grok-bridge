// server/worker.mjs
import path3 from "node:path";

// server/runner.mjs
import { spawn as spawn2 } from "node:child_process";
import { createWriteStream, writeFileSync } from "node:fs";
import { promises as fsp2 } from "node:fs";
import path2 from "node:path";

// server/common.mjs
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
var SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
var PLUGIN_ROOT = path.resolve(SERVER_DIR, "..");
var HOME_GROK_EXE = path.join(
  os.homedir(),
  ".grok",
  "bin",
  process.platform === "win32" ? "grok.exe" : "grok"
);
var GROK_EXE = process.env.GROK_BRIDGE_GROK_EXE || (fs.existsSync(HOME_GROK_EXE) ? HOME_GROK_EXE : process.platform === "win32" ? "grok.exe" : "grok");
var GROK_ARG_PREFIX = (() => {
  const raw = process.env.GROK_BRIDGE_GROK_ARGS_PREFIX;
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("GROK_BRIDGE_GROK_ARGS_PREFIX must be a JSON array of strings.");
  }
  return parsed;
})();
var BRIDGE_HOME = process.env.GROK_BRIDGE_HOME || path.join(os.homedir(), ".grok", "bridge");
var JOBS_DIR = path.join(BRIDGE_HOME, "jobs");
var AUTH_FILE = path.join(os.homedir(), ".grok", "auth.json");
var TERMINAL_STATES = /* @__PURE__ */ new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
  "timed_out",
  "orphaned"
]);
var CONTINUATION_STOP_REASONS = /* @__PURE__ */ new Set(["max_tokens", "max_turn_requests"]);
var RECOVERABLE_TEXT = /max(?:imum)?\s+turns?\s+reached|max[_ -]?turn(?:s|_requests)?|max[_ -]?tokens?|token\s+limit|context\s+(?:window|length|limit)|too\s+many\s+tokens/i;
var BLOCKER_TEXT = /not authenticated|authentication|unauthorized|invalid api key|login\s+--oauth|quota|rate limit|too many requests|insufficient credits|cannot resume this session|invalid request|unexpected argument|unsupported (?:model|effort)/i;
var WORKSPACE_DENIES = [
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
  "Bash(Restart-Computer*)"
];
var READ_ONLY_ALLOWS = [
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
  "Bash(Select-String *)"
];
function composeContinuationPrompt(request, attempt) {
  return [
    "Continue the same delegated task in this persisted Grok session.",
    "This is continuation attempt " + attempt + " after an execution boundary, not a new task.",
    "Do not restart the analysis. Inspect the current workspace and session TODO state, preserve completed work, and continue from the last unfinished step.",
    "If a previous optional tool was denied or unavailable, use permitted built-in read/search tools or another allowed approach instead of stopping or repeating the same denied call.",
    "Keep working through internal context compaction. Only end normally after satisfying the original acceptance criteria and running proportionate checks.",
    "Return the final outcome, files changed, checks and results, and any genuine blocker. Do not return token accounting or an intermediate status as the final answer.",
    "Original task remains authoritative:",
    request.prompt
  ].join("\n");
}
function buildGrokArgs(request, promptFile, options = {}) {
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
    "streaming-json"
  ];
  if (request.model && !resume) args.push("--model", request.model);
  if (!request.webSearch) args.push("--disable-web-search");
  if (request.autonomy === "read_only") {
    args.push("--permission-mode", "dontAsk", "--sandbox", "strict");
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
async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, "utf8"));
}
async function writeJson(file, value) {
  const temporary = file + "." + randomUUID() + ".tmp";
  await fsp.writeFile(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(temporary, file);
      return;
    } catch (error) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(error?.code) || attempt >= 9) {
        await fsp.rm(temporary, { force: true }).catch(() => {
        });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
async function readStatus(jobDir2) {
  return readJson(path.join(jobDir2, "status.json"));
}
async function updateStatus(jobDir2, patch) {
  const lockFile = path.join(jobDir2, "status.lock");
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
      if (owner && !isProcessRunning(owner) || stat && Date.now() - stat.mtimeMs > 3e4) {
        await fsp.rm(lockFile, { force: true }).catch(() => {
        });
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  if (!lock) throw new Error("Timed out acquiring the job status lock.");
  try {
    let current = {};
    try {
      current = await readStatus(jobDir2);
    } catch {
    }
    if (TERMINAL_STATES.has(current.state) && patch.state && patch.state !== current.state) {
      return current;
    }
    const next = { ...current, ...patch, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    await writeJson(path.join(jobDir2, "status.json"), next);
    return next;
  } finally {
    await lock.close().catch(() => {
    });
    await fsp.rm(lockFile, { force: true }).catch(() => {
    });
  }
}
function parseGrokOutput(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return { parsed: null, raw: "" };
  try {
    const single = JSON.parse(trimmed);
    if (["end", "error", "result"].includes(single?.type)) {
      return {
        parsed: { ...single, text: single.text || single.result || "", eventTypes: [single.type] },
        raw: trimmed
      };
    }
    return { parsed: single, raw: trimmed };
  } catch {
    const events = [];
    for (const line of trimmed.split(/\r?\n/)) {
      try {
        events.push(JSON.parse(line));
      } catch {
      }
    }
    if (events.length) {
      const terminal = [...events].reverse().find((event) => event?.type === "end" || event?.type === "error" || event?.type === "result");
      const textOutput = events.filter((event) => event?.type === "text" && typeof event.data === "string").map((event) => event.data).join("");
      return {
        parsed: terminal ? {
          ...terminal,
          text: textOutput || terminal.text || terminal.result || "",
          eventTypes: [...new Set(events.map((event) => event?.type).filter(Boolean))]
        } : null,
        raw: trimmed
      };
    }
    return { parsed: null, raw: trimmed };
  }
}
function classifyGrokOutcome(outcome, parsed, request) {
  const output = parsed?.parsed;
  const stopReason = String(output?.stopReason || output?.stop_reason || "").toLowerCase().replace(/[_ -]/g, "");
  const diagnostic = [
    outcome.stderr,
    output?.message,
    ...(output?.errors || []).map(
      (error) => typeof error === "string" ? error : JSON.stringify(error)
    )
  ].filter(Boolean).join("\n");
  if (outcome.totalTimedOut) {
    return { state: "timed_out", reason: "The logical job reached its total deadline." };
  }
  if (outcome.noProgressTimedOut) {
    return {
      state: "continue",
      reason: "No Grok events were emitted before the progress watchdog expired.",
      noProgress: true
    };
  }
  if (outcome.outputLimitExceeded) {
    return { state: "failed", reason: "Grok exceeded the per-attempt output limit." };
  }
  if (stopReason === "endturn" || output?.type === "result" && output?.subtype === "success" && output?.is_error !== true) {
    return { state: "completed", reason: "Grok emitted a normal final end_turn." };
  }
  if (stopReason === "refusal" || BLOCKER_TEXT.test(diagnostic)) {
    return {
      state: "blocked",
      reason: diagnostic.trim().slice(-4e3) || "Grok reported a non-recoverable blocker."
    };
  }
  const reachedConfiguredTurns = stopReason === "cancelled" && Number.isFinite(Number(output?.num_turns)) && Number(output.num_turns) >= request.maxTurns;
  if (/^(?:maxtokens|maxturnrequests|contextwindow|contextlength|contextlengthexceeded|contextlimit|tokenlimit)$/.test(
    stopReason
  ) || CONTINUATION_STOP_REASONS.has(
    stopReason === "maxtokens" ? "max_tokens" : stopReason === "maxturnrequests" ? "max_turn_requests" : stopReason
  ) || RECOVERABLE_TEXT.test(diagnostic) || reachedConfiguredTurns) {
    return {
      state: "continue",
      reason: "Grok reached a recoverable turn, token, or context boundary."
    };
  }
  if (!output) {
    return {
      state: "failed",
      reason: diagnostic.trim().slice(-4e3) || "Grok produced no parseable terminal event."
    };
  }
  if (stopReason === "cancelled") {
    return {
      state: "continue",
      reason: "Grok stopped before a final result without a non-recoverable blocker; resume the same session and continue with permitted tools."
    };
  }
  if (outcome.code !== 0) {
    return {
      state: "failed",
      reason: diagnostic.trim().slice(-4e3) || "Grok exited with code " + outcome.code + "."
    };
  }
  return { state: "continue", reason: "Grok exited without an explicit normal final stop." };
}
function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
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
    }
  }, 2e3);
  escalation.unref?.();
  return true;
}
function publicRequest(request) {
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
    deadlineAt: request.deadlineAt
  };
}

// server/runner.mjs
var MAX_ATTEMPT_OUTPUT_BYTES = 24 * 1024 * 1024;
function closeStream(stream) {
  return new Promise((resolve) => stream.end(resolve));
}
async function runAttempt(jobDir2, request, attemptNumber, promptFile, resume) {
  const attemptDir = path2.join(jobDir2, "attempts", String(attemptNumber).padStart(4, "0"));
  await fsp2.mkdir(attemptDir, { recursive: true });
  const stdoutPath = path2.join(attemptDir, "stdout.log");
  const stderrPath = path2.join(attemptDir, "stderr.log");
  const stdoutStream = createWriteStream(stdoutPath, { flags: "w" });
  const stderrStream = createWriteStream(stderrPath, { flags: "w" });
  const aggregateStdout = createWriteStream(path2.join(jobDir2, "stdout.log"), { flags: "a" });
  const aggregateStderr = createWriteStream(path2.join(jobDir2, "stderr.log"), { flags: "a" });
  const header = `
===== attempt ${attemptNumber}${resume ? " (resume)" : ""} =====
`;
  aggregateStdout.write(header);
  aggregateStderr.write(header);
  const stdout = [];
  const stderr = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let outputLimitExceeded = false;
  let noProgressTimedOut = false;
  let totalTimedOut = false;
  let lastActivity = Date.now();
  let lastPersistedActivity = 0;
  let child;
  let monitor;
  try {
    child = spawn2(GROK_EXE, buildGrokArgs(request, promptFile, { resume }), {
      cwd: request.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env
    });
    writeFileSync(path2.join(jobDir2, "grok.pid"), String(child.pid), "utf8");
    const outcomePromise = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const collect = (target, chunk, stream, aggregate, kind) => {
      lastActivity = Date.now();
      if (lastActivity - lastPersistedActivity >= 5e3) {
        lastPersistedActivity = lastActivity;
        void updateStatus(jobDir2, { lastActivityAt: new Date(lastActivity).toISOString() });
      }
      stream.write(chunk);
      aggregate.write(chunk);
      if (kind === "stdout") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if (stdoutBytes + stderrBytes <= MAX_ATTEMPT_OUTPUT_BYTES) {
        target.push(chunk);
      } else if (!outputLimitExceeded) {
        outputLimitExceeded = true;
        killProcessTree(child.pid);
      }
    };
    child.stdout.on("data", (chunk) => collect(stdout, chunk, stdoutStream, aggregateStdout, "stdout"));
    child.stderr.on("data", (chunk) => collect(stderr, chunk, stderrStream, aggregateStderr, "stderr"));
    await updateStatus(jobDir2, { grokPid: child.pid, lastActivityAt: (/* @__PURE__ */ new Date()).toISOString() });
    monitor = setInterval(() => {
      const now = Date.now();
      if (now >= Date.parse(request.deadlineAt)) {
        totalTimedOut = true;
        killProcessTree(child.pid);
      } else if (now - lastActivity >= request.noProgressSeconds * 1e3) {
        noProgressTimedOut = true;
        killProcessTree(child.pid);
      }
    }, 1e3);
    monitor.unref?.();
    const outcome = await outcomePromise;
    clearInterval(monitor);
    await Promise.all([
      closeStream(stdoutStream),
      closeStream(stderrStream),
      closeStream(aggregateStdout),
      closeStream(aggregateStderr)
    ]);
    return {
      ...outcome,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      outputLimitExceeded,
      noProgressTimedOut,
      totalTimedOut,
      attemptDir
    };
  } catch (error) {
    if (monitor) clearInterval(monitor);
    if (child?.pid) killProcessTree(child.pid);
    stdoutStream.end();
    stderrStream.end();
    aggregateStdout.end();
    aggregateStderr.end();
    throw error;
  }
}
async function runLogicalJob(jobDir2, options = {}) {
  const request = await readJson(path2.join(jobDir2, "request.json"));
  const originalPrompt = path2.join(jobDir2, "prompt.txt");
  const attempts = [];
  let continuations = 0;
  let consecutiveNoProgress = 0;
  await updateStatus(jobDir2, {
    state: "running",
    startedAt: (/* @__PURE__ */ new Date()).toISOString(),
    workerPid: options.workerPid || process.pid,
    attemptCount: 0
  });
  for (let attemptNumber = 1; ; attemptNumber += 1) {
    const current = await readStatus(jobDir2).catch(() => ({}));
    if (["cancelled", "orphaned"].includes(current.state)) {
      return await readJson(path2.join(jobDir2, "result.json")).catch(() => ({
        state: current.state,
        reason: current.reason || current.error,
        attempts
      }));
    }
    if (Date.now() >= Date.parse(request.deadlineAt)) {
      const result2 = {
        state: "timed_out",
        reason: "The logical job reached its total deadline before another attempt could start.",
        attempts
      };
      await writeJson(path2.join(jobDir2, "result.json"), result2);
      await updateStatus(jobDir2, {
        state: result2.state,
        completedAt: (/* @__PURE__ */ new Date()).toISOString(),
        attemptCount: attempts.length,
        reason: result2.reason
      });
      return result2;
    }
    const resume = Boolean(request.resumeSessionId) || attemptNumber > 1;
    let promptFile = originalPrompt;
    if (attemptNumber > 1) {
      const attemptDir = path2.join(jobDir2, "attempts", String(attemptNumber).padStart(4, "0"));
      await fsp2.mkdir(attemptDir, { recursive: true });
      promptFile = path2.join(attemptDir, "prompt.txt");
      await fsp2.writeFile(
        promptFile,
        composeContinuationPrompt(request, attemptNumber - 1),
        "utf8"
      );
    }
    await updateStatus(jobDir2, {
      state: attemptNumber === 1 ? "running" : "continuing",
      attemptCount: attemptNumber,
      continuationCount: continuations,
      currentAttemptStartedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    const outcome = await runAttempt(jobDir2, request, attemptNumber, promptFile, resume);
    const latest = await readStatus(jobDir2).catch(() => ({}));
    if (latest.state === "cancelled") return { state: "cancelled", attempts };
    const parsed = parseGrokOutput(outcome.stdout);
    const classification = classifyGrokOutcome(outcome, parsed, request);
    const attempt = {
      attempt: attemptNumber,
      resume,
      state: classification.state,
      reason: classification.reason,
      exitCode: outcome.code,
      signal: outcome.signal,
      stopReason: parsed.parsed?.stopReason || parsed.parsed?.stop_reason || null,
      noProgressTimedOut: outcome.noProgressTimedOut,
      totalTimedOut: outcome.totalTimedOut,
      outputLimitExceeded: outcome.outputLimitExceeded,
      completedAt: (/* @__PURE__ */ new Date()).toISOString(),
      directory: path2.relative(jobDir2, outcome.attemptDir)
    };
    attempts.push(attempt);
    await writeJson(path2.join(jobDir2, "attempts.json"), attempts);
    if (classification.state === "continue") {
      continuations += 1;
      consecutiveNoProgress = classification.noProgress ? consecutiveNoProgress + 1 : 0;
      const continuationExhausted = continuations > request.maxContinuations;
      const noProgressExhausted = consecutiveNoProgress >= request.maxNoProgressAttempts;
      if (!continuationExhausted && !noProgressExhausted) {
        const continuedStatus = await updateStatus(jobDir2, {
          state: "continuing",
          attemptCount: attempts.length,
          continuationCount: continuations,
          consecutiveNoProgress,
          continuationReason: classification.reason
        });
        if (["cancelled", "orphaned"].includes(continuedStatus.state)) {
          return await readJson(path2.join(jobDir2, "result.json")).catch(() => ({
            state: continuedStatus.state,
            reason: continuedStatus.reason || continuedStatus.error,
            attempts
          }));
        }
        continue;
      }
      classification.state = "blocked";
      classification.reason = continuationExhausted ? "Grok exhausted the configured automatic continuation limit without a final result." : "Grok repeatedly emitted no progress and the watchdog stopped automatic retries.";
    }
    const result = {
      state: classification.state,
      reason: classification.reason,
      exitCode: outcome.code,
      signal: outcome.signal,
      output: parsed.parsed,
      rawOutput: parsed.parsed ? void 0 : parsed.raw,
      stderr: outcome.stderr.trim() || void 0,
      attempts,
      attemptCount: attempts.length,
      continuationCount: continuations,
      request: publicRequest(request)
    };
    await writeJson(path2.join(jobDir2, "result.json"), result);
    await updateStatus(jobDir2, {
      state: result.state,
      completedAt: (/* @__PURE__ */ new Date()).toISOString(),
      attemptCount: attempts.length,
      continuationCount: continuations,
      reason: result.reason,
      exitCode: outcome.code,
      signal: outcome.signal,
      grokPid: null
    });
    return result;
  }
}

// server/worker.mjs
var jobDir = process.argv[2];
if (!jobDir || !path3.isAbsolute(jobDir)) process.exit(2);
try {
  await runLogicalJob(jobDir, { workerPid: process.pid });
} catch (error) {
  await updateStatus(jobDir, {
    state: "failed",
    completedAt: (/* @__PURE__ */ new Date()).toISOString(),
    error: error instanceof Error ? error.message : String(error)
  }).catch(() => {
  });
  process.exitCode = 1;
}
