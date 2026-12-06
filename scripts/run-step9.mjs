import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const report = { startedAt: new Date().toISOString(), status: "running", checks: [] };
const checks = [
  ["Mandatory live scenarios 1,2,4,7,10", "scripts/test-mandatory.mjs", []],
  ["Publication, notifications and re-scoring", "scripts/test-architecture.mjs", ["--publication"]],
  ["Randomized action sequences and result lookup load", "scripts/test-architecture.mjs", ["--verification"]],
];
try {
  for (const [name, file, args] of checks) {
    console.log(`\n${name}`);
    const started = performance.now();
    const code = await new Promise((done, fail) => {
      const child = spawn(process.execPath, [resolve(root, file), ...args], { cwd: root, env: process.env, stdio: "inherit" });
      child.once("error", fail); child.once("exit", done);
    });
    report.checks.push({ name, status: code === 0 ? "passed" : "failed", elapsedMs: Math.round(performance.now() - started) });
    if (code !== 0) throw new Error(`${name} failed (${code})`);
  }
  report.status = "passed";
} catch (error) {
  report.status = "failed"; report.error = error.message; process.exitCode = 1;
} finally {
  report.completedAt = new Date().toISOString();
  mkdirSync(resolve(root, "docs/verification"), { recursive: true });
  writeFileSync(resolve(root, "docs/verification/step9-latest.json"), JSON.stringify(report, null, 2) + "\n");
}
