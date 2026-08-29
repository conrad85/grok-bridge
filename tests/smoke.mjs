import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(
  process.env.GROK_BRIDGE_SERVER_PATH || path.resolve(testDir, "..", "dist", "index.mjs"),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  stderr: "pipe",
});
const client = new Client({ name: "grok-bridge-smoke", version: "0.1.0" });

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));
  for (const required of [
    "grok_doctor",
    "grok_consult",
    "grok_start",
    "grok_poll",
    "grok_cancel",
    "grok_list",
    "grok_export_session",
  ]) {
    if (!names.has(required)) throw new Error("Missing MCP tool: " + required);
  }
  const doctor = await client.callTool({ name: "grok_doctor", arguments: {} });
  const doctorText = doctor.content?.find((item) => item.type === "text")?.text;
  const parsed = JSON.parse(doctorText);
  if (!parsed.grokExecutablePresent) throw new Error("Doctor could not find Grok Build.");
  process.stdout.write(
    "Smoke test passed: " + names.size + " tools; " + parsed.version + "\n",
  );
} finally {
  await client.close();
}
