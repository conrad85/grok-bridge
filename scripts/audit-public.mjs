import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ignoredDirectories = new Set([".git", "node_modules", "coverage", "dist"]);
const forbiddenNames = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  "auth.json",
  "credentials",
  "id_rsa",
  "id_ed25519",
]);
const forbiddenExtensions = new Set([".key", ".p12", ".pem", ".pfx"]);
const patterns = [
  ["private key", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g],
  ["API key", /\b(?:sk|xai)-[A-Za-z0-9_-]{20,}\b/g],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["Windows user profile", /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+/g],
  ["Unix user profile", /\/(?:Users|home)\/[^/\s"'<>]+/g],
];

async function filesUnder(directory) {
  const output = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...(await filesUnder(absolute)));
    else if (entry.isFile()) output.push(absolute);
  }
  return output;
}

const findings = [];
for (const file of await filesUnder(root)) {
  const relative = path.relative(root, file).split(path.sep).join("/");
  const base = path.basename(file).toLowerCase();
  if (forbiddenNames.has(base) || forbiddenExtensions.has(path.extname(base))) {
    findings.push(`${relative}: forbidden sensitive filename`);
    continue;
  }

  const buffer = await fs.readFile(file);
  if (buffer.includes(0)) continue;
  const text = buffer.toString("utf8");
  for (const [label, pattern] of patterns) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) findings.push(`${relative}: possible ${label}`);
  }
}

if (findings.length) {
  process.stderr.write(`Public-data audit failed:\n${findings.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Public-data audit passed.\n");
}
