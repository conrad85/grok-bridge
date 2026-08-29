import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const cwd = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!cwd) throw new Error("Pass the absolute fixture directory.");
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(
  process.env.GROK_BRIDGE_SERVER_PATH || path.resolve(testDir, "..", "dist", "index.mjs"),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  stderr: "pipe",
});
const client = new Client({ name: "grok-bridge-builder", version: "0.1.0" });
const terminal = new Set(["completed", "failed", "cancelled", "timed_out", "orphaned"]);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function parseTool(response) {
  if (response.isError) {
    throw new Error(response.content?.find((item) => item.type === "text")?.text || "Tool failed.");
  }
  return JSON.parse(response.content?.find((item) => item.type === "text")?.text);
}

try {
  await client.connect(transport);
  const started = parseTool(
    await client.callTool({
      name: "grok_start",
      arguments: {
        prompt: "Edit bridge-fixture.txt so its entire content is exactly the single line beta. Do not create, rename, or edit any other file. Read the result back and report it.",
        cwd,
        role: "builder",
        effort: "xhigh",
        max_turns: 8,
        timeout_seconds: 300,
        web_search: false,
      },
    }),
  );
  let snapshot;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    snapshot = parseTool(
      await client.callTool({
        name: "grok_poll",
        arguments: { job_id: started.jobId, max_chars: 8000 },
      }),
    );
    if (terminal.has(snapshot.status.state)) break;
    await sleep(500);
  }
  if (snapshot?.status?.state !== "completed") {
    throw new Error("Builder job did not complete: " + JSON.stringify(snapshot));
  }
  const content = (await readFile(path.join(cwd, "bridge-fixture.txt"), "utf8")).trim();
  if (content !== "beta") throw new Error("Builder did not edit the fixture correctly: " + content);
  process.stdout.write(
    "Builder test passed; job " + started.jobId + "; session " + started.sessionId + "\n",
  );
} finally {
  await client.close();
}
