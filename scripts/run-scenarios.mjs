import { spawnSync } from "node:child_process";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const scenarios = [
  ["Transactional application/payment outbox", "@parikshahub/candidate-service", "test:scenario1"],
  ["Seeded randomized allocation invariants", "@parikshahub/exam-service", "test:properties"],
  ["Allocation and 900,000-applicant capacity benchmark", "@parikshahub/exam-service", "test:scenario2"],
  ["Duplicate and resumable answer-sheet ingestion", "@parikshahub/exam-service", "test:scenario7"],
  ["Answer-key revisions and scoring recovery", "@parikshahub/exam-service", "test:scenario10"],
  ["Admit-card worker crash recovery", "@parikshahub/documents-worker", "test"],
  ["Result outbox, notification retries, deduplication and DLQ", "@parikshahub/notifications-worker", "test:phase7"],
];

for (const [label, workspace, script] of scenarios) {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(npm, ["--workspace", workspace, "run", script], {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`\nStopped: ${label} failed with exit code ${result.status ?? "unknown"}.`);
    process.exit(result.status ?? 1);
  }
}

console.log("\nAll ParikshaHub scenario checks passed.");
