import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outdir = path.join(root, "dist");

await build({
  entryPoints: [path.join(root, "server", "index.mjs"), path.join(root, "server", "worker.mjs")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outdir,
  outExtension: { ".js": ".mjs" },
  legalComments: "none",
  logLevel: "warning",
});

for (const name of ["index.mjs", "worker.mjs"]) {
  const file = path.join(outdir, name);
  const content = await fs.readFile(file, "utf8");
  await fs.writeFile(file, content.replace(/[ \t]+$/gm, ""), "utf8");
}
