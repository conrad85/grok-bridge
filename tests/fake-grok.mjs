import { promises as fs } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("fake-grok 1.0.0\n");
  process.exit(0);
}

const scenario = process.env.FAKE_GROK_SCENARIO || "complete";
const stateFile = process.env.FAKE_GROK_STATE;
let attempt = 1;
if (stateFile) {
  const previous = Number(await fs.readFile(stateFile, "utf8").catch(() => "0"));
  attempt = previous + 1;
  await fs.writeFile(stateFile, String(attempt), "utf8");
}
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};
const sessionId = valueAfter("--resume") || valueAfter("--session-id") || "fake-session";
const maxTurns = Number(valueAfter("--max-turns") || 1);
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");

if (scenario === "silent") {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  process.exit(0);
}

if (scenario === "long_running") {
  for (let index = 0; index < 600; index += 1) {
    emit({ type: "thought", data: "heartbeat " + index });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.exit(0);
}

if (scenario === "blocker") {
  emit({ type: "error", message: "Authentication failed; run grok login --oauth", sessionId });
  process.exit(1);
}

if (scenario === "always_continue") {
  emit({ type: "text", data: "still working" });
  emit({ type: "end", stopReason: "cancelled", sessionId, num_turns: maxTurns });
  process.stderr.write("Error: max turns reached\n");
  process.exit(1);
}

if (attempt === 1 && scenario === "max_exit1_then_final") {
  emit({ type: "text", data: "intermediate" });
  emit({ type: "end", stopReason: "cancelled", sessionId, num_turns: maxTurns });
  process.stderr.write("Error: max turns reached\n");
  process.exit(1);
}

if (attempt === 1 && scenario === "cancel_exit0_then_final") {
  emit({ type: "text", data: "intermediate" });
  emit({ type: "end", stopReason: "cancelled", sessionId, num_turns: maxTurns });
  process.exit(0);
}

if (attempt === 1 && scenario === "cancel_below_max_then_final") {
  emit({ type: "text", data: "optional tool denied" });
  emit({ type: "end", stopReason: "cancelled", sessionId, num_turns: 1 });
  process.exit(0);
}

if (attempt === 1 && scenario === "context_then_final") {
  emit({ type: "text", data: "compacting context" });
  emit({ type: "end", stopReason: "context_window", sessionId, num_turns: 1 });
  process.exit(0);
}

if (attempt === 1 && scenario === "blocker_word_in_text_then_final") {
  emit({ type: "text", data: "I inspected authentication and quota handling." });
  emit({ type: "end", stopReason: "max_turn_requests", sessionId, num_turns: maxTurns });
  process.exit(1);
}

if (scenario === "result_success") {
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "FINAL_OK",
    session_id: sessionId,
  });
  process.exit(0);
}

emit({ type: "text", data: "FINAL_OK" });
emit({ type: "end", stopReason: "end_turn", sessionId, num_turns: 1 });
