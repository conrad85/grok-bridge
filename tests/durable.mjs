import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { buildGrokArgs, requireDirectory } from "../server/common.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, "..", "server", "index.mjs");
const fakeGrok = path.join(testDir, "fake-grok.mjs");
const terminal = new Set(["completed", "blocked", "failed", "cancelled", "timed_out", "orphaned"]);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function parseTool(response) {
  if (response.isError) {
    throw new Error(response.content?.find((item) => item.type === "text")?.text || "Tool failed.");
  }
  return JSON.parse(response.content?.find((item) => item.type === "text")?.text);
}

async function runScenario(scenario, overrides = {}, cancel = false) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "grok-bridge-nonrepo-"));
  const workspace = path.join(fixture, "workspace");
  const bridgeHome = path.join(fixture, "bridge");
  await fs.mkdir(workspace);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    stderr: "pipe",
    env: {
      ...process.env,
      XAI_API_KEY: "fake-test-key",
      GROK_BRIDGE_HOME: bridgeHome,
      GROK_BRIDGE_GROK_EXE: process.execPath,
      GROK_BRIDGE_GROK_ARGS_PREFIX: JSON.stringify([fakeGrok]),
      FAKE_GROK_SCENARIO: scenario,
      FAKE_GROK_STATE: path.join(fixture, "attempt.txt"),
    },
  });
  const client = new Client({ name: "grok-bridge-durable", version: "0.1.0" });
  try {
    await client.connect(transport);
    const started = parseTool(
      await client.callTool({
        name: "grok_start",
        arguments: {
          prompt: "Finish the deterministic fake task.",
          cwd: workspace,
          role: "builder",
          max_turns: 2,
          timeout_seconds: 30,
          max_continuations: 2,
          no_progress_seconds: 5,
          max_no_progress_attempts: 1,
          web_search: false,
          ...overrides,
        },
      }),
    );
    if (cancel) {
      await sleep(150);
      parseTool(
        await client.callTool({
          name: "grok_cancel",
          arguments: { job_id: started.jobId },
        }),
      );
    }
    let snapshot;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      snapshot = parseTool(
        await client.callTool({
          name: "grok_poll",
          arguments: { job_id: started.jobId, max_chars: 8_000 },
        }),
      );
      if (terminal.has(snapshot.status.state)) break;
      await sleep(50);
    }
    assert.ok(snapshot?.result, "logical job should persist a final result");
    assert.equal(await fs.stat(path.join(workspace, ".git")).catch(() => null), null);
    return snapshot;
  } finally {
    await client.close();
  }
}

for (const scenario of [
  "max_exit1_then_final",
  "cancel_exit0_then_final",
  "cancel_below_max_then_final",
  "context_then_final",
  "blocker_word_in_text_then_final",
]) {
  const snapshot = await runScenario(scenario);
  assert.equal(snapshot.status.state, "completed", scenario);
  assert.equal(snapshot.result.attemptCount, 2, scenario);
  assert.match(snapshot.result.output.text, /FINAL_OK/, scenario);
  assert.equal(snapshot.result.attempts[0].state, "continue", scenario);
  assert.equal(snapshot.result.attempts[1].state, "completed", scenario);
}

const resultSuccess = await runScenario("result_success");
assert.equal(resultSuccess.status.state, "completed");
assert.match(resultSuccess.result.output.text, /FINAL_OK/);

const blocker = await runScenario("blocker");
assert.equal(blocker.status.state, "blocked");
assert.match(blocker.result.reason, /Authentication failed/i);

const exhausted = await runScenario("always_continue", { max_continuations: 1 });
assert.equal(exhausted.status.state, "blocked");
assert.equal(exhausted.result.attemptCount, 2);
assert.match(exhausted.result.reason, /continuation limit/i);

const noProgress = await runScenario("silent", {
  no_progress_seconds: 1,
  max_no_progress_attempts: 1,
});
assert.equal(noProgress.status.state, "blocked");
assert.equal(noProgress.result.attemptCount, 1);
assert.match(noProgress.result.reason, /no progress/i);

const cancelled = await runScenario("long_running", {}, true);
assert.equal(cancelled.status.state, "cancelled");
assert.equal(cancelled.result.state, "cancelled");

const readOnlyArgs = buildGrokArgs(
  {
    cwd: process.cwd(),
    effort: "xhigh",
    maxTurns: 2,
    autonomy: "read_only",
    webSearch: false,
    sessionId: "00000000-0000-4000-8000-000000000000",
    resumeSessionId: null,
    model: null,
  },
  path.join(testDir, "prompt.txt"),
);
for (const denied of ["Edit", "Write", "MultiEdit", "ApplyPatch"]) {
  assert.ok(readOnlyArgs.some((value, index) => value === "--deny" && readOnlyArgs[index + 1] === denied));
}
assert.equal(readOnlyArgs.includes("NotebookEdit"), false);
assert.ok(readOnlyArgs.some((value, index) => value === "--sandbox" && readOnlyArgs[index + 1] === "strict"));
assert.throws(() => requireDirectory(os.homedir()), /home directory/i);

process.stdout.write("Durable logical-job tests passed, including a non-repository cwd.\n");
