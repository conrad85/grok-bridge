import { spawn } from "node:child_process";
import { createWriteStream, writeFileSync } from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import {
  GROK_EXE,
  buildGrokArgs,
  classifyGrokOutcome,
  composeContinuationPrompt,
  killProcessTree,
  parseGrokOutput,
  publicRequest,
  readJson,
  readStatus,
  updateStatus,
  writeJson,
} from "./common.mjs";

const MAX_ATTEMPT_OUTPUT_BYTES = 24 * 1024 * 1024;

function closeStream(stream) {
  return new Promise((resolve) => stream.end(resolve));
}

async function runAttempt(jobDir, request, attemptNumber, promptFile, resume) {
  const attemptDir = path.join(jobDir, "attempts", String(attemptNumber).padStart(4, "0"));
  await fsp.mkdir(attemptDir, { recursive: true });
  const stdoutPath = path.join(attemptDir, "stdout.log");
  const stderrPath = path.join(attemptDir, "stderr.log");
  const stdoutStream = createWriteStream(stdoutPath, { flags: "w" });
  const stderrStream = createWriteStream(stderrPath, { flags: "w" });
  const aggregateStdout = createWriteStream(path.join(jobDir, "stdout.log"), { flags: "a" });
  const aggregateStderr = createWriteStream(path.join(jobDir, "stderr.log"), { flags: "a" });
  const header = `\n===== attempt ${attemptNumber}${resume ? " (resume)" : ""} =====\n`;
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
    child = spawn(GROK_EXE, buildGrokArgs(request, promptFile, { resume }), {
      cwd: request.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    writeFileSync(path.join(jobDir, "grok.pid"), String(child.pid), "utf8");

    const outcomePromise = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    const collect = (target, chunk, stream, aggregate, kind) => {
      lastActivity = Date.now();
      if (lastActivity - lastPersistedActivity >= 5_000) {
        lastPersistedActivity = lastActivity;
        void updateStatus(jobDir, { lastActivityAt: new Date(lastActivity).toISOString() });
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

    await updateStatus(jobDir, { grokPid: child.pid, lastActivityAt: new Date().toISOString() });

    monitor = setInterval(() => {
      const now = Date.now();
      if (now >= Date.parse(request.deadlineAt)) {
        totalTimedOut = true;
        killProcessTree(child.pid);
      } else if (now - lastActivity >= request.noProgressSeconds * 1000) {
        noProgressTimedOut = true;
        killProcessTree(child.pid);
      }
    }, 1_000);
    monitor.unref?.();

    const outcome = await outcomePromise;
    clearInterval(monitor);
    await Promise.all([
      closeStream(stdoutStream),
      closeStream(stderrStream),
      closeStream(aggregateStdout),
      closeStream(aggregateStderr),
    ]);
    return {
      ...outcome,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      outputLimitExceeded,
      noProgressTimedOut,
      totalTimedOut,
      attemptDir,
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

export async function runLogicalJob(jobDir, options = {}) {
  const request = await readJson(path.join(jobDir, "request.json"));
  const originalPrompt = path.join(jobDir, "prompt.txt");
  const attempts = [];
  let continuations = 0;
  let consecutiveNoProgress = 0;

  await updateStatus(jobDir, {
    state: "running",
    startedAt: new Date().toISOString(),
    workerPid: options.workerPid || process.pid,
    attemptCount: 0,
  });

  for (let attemptNumber = 1; ; attemptNumber += 1) {
    const current = await readStatus(jobDir).catch(() => ({}));
    if (["cancelled", "orphaned"].includes(current.state)) {
      return await readJson(path.join(jobDir, "result.json")).catch(() => ({
        state: current.state,
        reason: current.reason || current.error,
        attempts,
      }));
    }
    if (Date.now() >= Date.parse(request.deadlineAt)) {
      const result = {
        state: "timed_out",
        reason: "The logical job reached its total deadline before another attempt could start.",
        attempts,
      };
      await writeJson(path.join(jobDir, "result.json"), result);
      await updateStatus(jobDir, {
        state: result.state,
        completedAt: new Date().toISOString(),
        attemptCount: attempts.length,
        reason: result.reason,
      });
      return result;
    }

    const resume = Boolean(request.resumeSessionId) || attemptNumber > 1;
    let promptFile = originalPrompt;
    if (attemptNumber > 1) {
      const attemptDir = path.join(jobDir, "attempts", String(attemptNumber).padStart(4, "0"));
      await fsp.mkdir(attemptDir, { recursive: true });
      promptFile = path.join(attemptDir, "prompt.txt");
      await fsp.writeFile(
        promptFile,
        composeContinuationPrompt(request, attemptNumber - 1),
        "utf8",
      );
    }

    await updateStatus(jobDir, {
      state: attemptNumber === 1 ? "running" : "continuing",
      attemptCount: attemptNumber,
      continuationCount: continuations,
      currentAttemptStartedAt: new Date().toISOString(),
    });
    const outcome = await runAttempt(jobDir, request, attemptNumber, promptFile, resume);

    const latest = await readStatus(jobDir).catch(() => ({}));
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
      completedAt: new Date().toISOString(),
      directory: path.relative(jobDir, outcome.attemptDir),
    };
    attempts.push(attempt);
    await writeJson(path.join(jobDir, "attempts.json"), attempts);

    if (classification.state === "continue") {
      continuations += 1;
      consecutiveNoProgress = classification.noProgress ? consecutiveNoProgress + 1 : 0;
      const continuationExhausted = continuations > request.maxContinuations;
      const noProgressExhausted = consecutiveNoProgress >= request.maxNoProgressAttempts;
      if (!continuationExhausted && !noProgressExhausted) {
        const continuedStatus = await updateStatus(jobDir, {
          state: "continuing",
          attemptCount: attempts.length,
          continuationCount: continuations,
          consecutiveNoProgress,
          continuationReason: classification.reason,
        });
        if (["cancelled", "orphaned"].includes(continuedStatus.state)) {
          return await readJson(path.join(jobDir, "result.json")).catch(() => ({
            state: continuedStatus.state,
            reason: continuedStatus.reason || continuedStatus.error,
            attempts,
          }));
        }
        continue;
      }
      classification.state = "blocked";
      classification.reason = continuationExhausted
        ? "Grok exhausted the configured automatic continuation limit without a final result."
        : "Grok repeatedly emitted no progress and the watchdog stopped automatic retries.";
    }

    const result = {
      state: classification.state,
      reason: classification.reason,
      exitCode: outcome.code,
      signal: outcome.signal,
      output: parsed.parsed,
      rawOutput: parsed.parsed ? undefined : parsed.raw,
      stderr: outcome.stderr.trim() || undefined,
      attempts,
      attemptCount: attempts.length,
      continuationCount: continuations,
      request: publicRequest(request),
    };
    await writeJson(path.join(jobDir, "result.json"), result);
    await updateStatus(jobDir, {
      state: result.state,
      completedAt: new Date().toISOString(),
      attemptCount: attempts.length,
      continuationCount: continuations,
      reason: result.reason,
      exitCode: outcome.code,
      signal: outcome.signal,
      grokPid: null,
    });
    return result;
  }
}
