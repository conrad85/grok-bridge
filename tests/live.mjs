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
const client = new Client({ name: "grok-bridge-live", version: "0.1.0" });

try {
  await client.connect(transport);
  const response = await client.callTool({
    name: "grok_consult",
    arguments: {
      prompt: "Reply with the exact token GROK_BRIDGE_LIVE_OK and no other text. Do not inspect files or call tools.",
      cwd,
      role: "general",
      effort: "xhigh",
      max_turns: 2,
      timeout_seconds: 300,
      web_search: false,
    },
  });
  if (response.isError) {
    throw new Error(response.content?.find((item) => item.type === "text")?.text || "Tool failed.");
  }
  const outerText = response.content?.find((item) => item.type === "text")?.text;
  const outer = JSON.parse(outerText);
  if (outer.state !== "completed") {
    throw new Error("Live job did not complete: " + JSON.stringify(outer));
  }
  if (!JSON.stringify(outer.output || outer.rawOutput).includes("GROK_BRIDGE_LIVE_OK")) {
    throw new Error("Expected live token was absent: " + JSON.stringify(outer));
  }
  process.stdout.write(
    "Live test passed at xhigh effort; session " + outer.sessionId + "\n",
  );
} finally {
  await client.close();
}
