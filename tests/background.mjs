import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(testDir, "..");
const serverPath = path.resolve(
  process.env.GROK_BRIDGE_SERVER_PATH || path.join(pluginRoot, "dist", "index.mjs"),
);
const cwd = path.resolve(process.argv[2] || pluginRoot);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  stderr: "pipe",
});
const client = new Client({ name: "grok-bridge-background", version: "0.1.0" });
const terminal = new Set(["completed", "failed", "cancelled", "timed_out", "orphaned"]);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function parseTool(response) {
  if (response.isError) {
    throw new Error(response.content?.find((item) => item.type === "text")?.text || "Tool failed.");
  }
  const body = response.content?.find((item) => item.type === "text")?.text;
  return JSON.parse(body);
}

try {
  await client.connect(transport);
  const started = parseTool(
    await client.callTool({
      name: "grok_start",
      arguments: {
        prompt: "Reply with the exact token GROK_BRIDGE_BACKGROUND_OK and no other text. Do not inspect or edit files and do not call tools.",
        cwd,
        role: "general",
        effort: "xhigh",
        max_turns: 2,
        timeout_seconds: 300,
        web_search: false,
      },
    }),
  );

  let snapshot;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    snapshot = parseTool(
      await client.callTool({
        name: "grok_poll",
        arguments: { job_id: started.jobId, max_chars: 4000 },
      }),
    );
    if (terminal.has(snapshot.status.state)) break;
    await sleep(500);
  }
  if (snapshot?.status?.state !== "completed") {
    throw new Error("Background job did not complete: " + JSON.stringify(snapshot));
  }
  if (!JSON.stringify(snapshot.result).includes("GROK_BRIDGE_BACKGROUND_OK")) {
    throw new Error("Expected background token was absent: " + JSON.stringify(snapshot));
  }
  process.stdout.write(
    "Background test passed; job " +
      started.jobId +
      "; session " +
      started.sessionId +
      "\n",
  );
} finally {
  await client.close();
}
