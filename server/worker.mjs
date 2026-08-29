import path from "node:path";
import { runLogicalJob } from "./runner.mjs";
import { updateStatus } from "./common.mjs";

const jobDir = process.argv[2];
if (!jobDir || !path.isAbsolute(jobDir)) process.exit(2);

try {
  await runLogicalJob(jobDir, { workerPid: process.pid });
} catch (error) {
  await updateStatus(jobDir, {
    state: "failed",
    completedAt: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error),
  }).catch(() => {});
  process.exitCode = 1;
}
