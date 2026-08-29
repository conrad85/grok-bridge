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
const client = new Client({ name: "grok-bridge-protocol", version: "0.2.0" });

try {
  await client.connect(transport);
  const response = await client.listTools();
  const names = new Set(response.tools.map((tool) => tool.name));
  const required = [
    "grok_doctor",
    "grok_consult",
    "grok_start",
    "grok_poll",
    "grok_cancel",
    "grok_list",
    "grok_export_session",
  ];
  for (const name of required) {
    if (!names.has(name)) throw new Error(`Missing MCP tool: ${name}`);
  }

  const doctor = await client.callTool({ name: "grok_doctor", arguments: {} });
  if (doctor.isError) throw new Error("grok_doctor returned an MCP error");
  const body = doctor.content?.find((item) => item.type === "text")?.text;
  const parsed = JSON.parse(body);
  if (parsed.defaultReasoningEffort !== "xhigh") {
    throw new Error("Expected xhigh default effort.");
  }
  if (typeof parsed.grokExecutablePresent !== "boolean") {
    throw new Error("Doctor response is missing executable readiness.");
  }
  process.stdout.write(`Protocol test passed: ${names.size} tools.\n`);
} finally {
  await client.close();
}
