import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import {
  GROK_EXE,
  buildGrokArgs,
  killProcessTree,
  parseGrokOutput,
  readJson,
  readStatus,
  updateStatus,
  writeJson,
} from "./common.mjs";

const jobDir = process.argv[2];
if (!jobDir || !path.isAbsolute(jobDir)) process.exit(2);

const request = await readJson(path.join(jobDir, "request.json"));
const promptFile = path.join(jobDir, "prompt.txt");
const stdoutPath = path.join(jobDir, "stdout.log");
const stderrPath = path.join(jobDir, "stderr.log");
const startedAt = new Date().toISOString();

await updateStatus(jobDir, {
  state: "running",
  startedAt,
  workerPid: process.pid,
});

const args = buildGrokArgs(request, promptFile);
const stdoutStream = createWriteStream(stdoutPath, { flags: "w" });
const stderrStream = createWriteStream(stderrPath, { flags: "w" });
let child;
let timedOut = false;

try {
  child = spawn(GROK_EXE, args, {
    cwd: request.cwd,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  await updateStatus(jobDir, { grokPid: child.pid });
  child.stdout.pipe(stdoutStream);
  child.stderr.pipe(stderrStream);

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child.pid);
  }, request.timeoutSeconds * 1000);

  const outcome = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);

  await Promise.all([
    new Promise((resolve) => stdoutStream.end(resolve)),
    new Promise((resolve) => stderrStream.end(resolve)),
  ]);

  const latest = await readStatus(jobDir).catch(() => ({}));
  if (latest.state === "cancelled") process.exit(0);

  const stdout = await fsp.readFile(stdoutPath, "utf8").catch(() => "");
  const parsed = parseGrokOutput(stdout);
  const completedAt = new Date().toISOString();
  const state = timedOut ? "timed_out" : outcome.code === 0 ? "completed" : "failed";
  await writeJson(path.join(jobDir, "result.json"), {
    state,
    exitCode: outcome.code,
    signal: outcome.signal,
    timedOut,
    output: parsed.parsed,
    rawOutput: parsed.parsed ? undefined : parsed.raw,
  });
  await updateStatus(jobDir, {
    state,
    completedAt,
    exitCode: outcome.code,
    signal: outcome.signal,
    timedOut,
  });
} catch (error) {
  stdoutStream.end();
  stderrStream.end();
  await updateStatus(jobDir, {
    state: "failed",
    completedAt: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error),
  }).catch(() => {});
  process.exitCode = 1;
}
