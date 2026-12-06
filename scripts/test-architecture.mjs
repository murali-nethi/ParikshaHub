import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pool } from "pg";
import { parse } from "dotenv";

const verificationOnly = process.argv.includes("--verification");
const publicationOnly = process.argv.includes("--publication");
const root = resolve(import.meta.dirname, "..");
const local = (() => { try { return parse(readFileSync(resolve(root, "services/candidate-service/.env"))); } catch { return {}; } })();
const base = new URL(process.env.ARCH_TEST_ADMIN_URL ?? local.DATABASE_URL ?? "postgresql://pariksha:pariksha@localhost:5432/postgres");
base.pathname = "/postgres"; base.search = "";
const admin = new Pool({ connectionString: base.toString(), connectionTimeoutMillis: 5000 });
const prefix = `parikshahub_arch_${randomBytes(6).toString("hex")}`;
const databases = ["candidate", "eligibility", "exam"].map(name => `${prefix}_${name}`);
const created = [];
const env = { ...process.env, EXAM_OPERATOR_KEY: "architecture-test-only", JWT_SECRET: "architecture-test-only-secret", RABBITMQ_URL: process.env.RABBITMQ_URL ?? local.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672", ARCH_TEST_NAMESPACE: prefix, WORK_QUEUE_NAMESPACE: prefix, ALLOW_MANUAL_APPLICANT_IMPORT: "false" };
function run(file, args, cwd = root) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [file, ...args], { cwd, env, stdio: "inherit" });
    child.once("error", fail); child.once("exit", code => code === 0 ? done() : fail(new Error(`Test command exited ${code}`)));
  });
}
try {
  for (const [index, db] of databases.entries()) {
    if (!/^parikshahub_arch_[a-f0-9]+_(candidate|eligibility|exam)$/.test(db)) throw new Error("Unsafe test database name");
    await admin.query(`CREATE DATABASE "${db}"`); created.push(db);
    const url = new URL(base); url.pathname = `/${db}`;
    env[["DATABASE_URL", "ELIGIBILITY_DATABASE_URL", "EXAM_DATABASE_URL"][index]] = url.toString();
  }
  for (const service of ["candidate", "eligibility", "exam"]) {
    await run(resolve(root, "node_modules/prisma/build/index.js"), ["migrate", "deploy"], resolve(root, `services/${service}-service`));
  }
  if (verificationOnly) {
    await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", "services/candidate-service/tests/verification.test.ts"]);
  } else if (publicationOnly) {
    for (const file of ["services/exam-service/tests/publication.test.ts", "workers/notifications/tests/phase7.test.ts", "services/exam-service/tests/scenario10.test.ts"]) await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", file]);
  } else {
    await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", "services/eligibility-service/tests/architecture.test.ts"]);
    await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", "services/candidate-service/tests/scenario1.test.ts"]);
  }
} finally {
  if (publicationOnly) {
    const amqp = (await import("amqplib")).default;
    const conn = await amqp.connect(env.RABBITMQ_URL); const ch = await conn.createChannel();
    for (const name of ["notifications.result-events","notifications.retry.wait","notifications.dead-letter","notifications.delivery-jobs","scoring.runs","scoring.runs.retry","scoring.runs.dead"]) await ch.deleteQueue(prefix + "." + name);
    for (const name of ["results.events","notifications.retry","notifications.dead","notifications.deliveries","scoring.jobs","scoring.retry","scoring.dead"]) await ch.deleteExchange(prefix + "." + name);
    await ch.close(); await conn.close();
  }
  for (const db of created) await admin.query(`DROP DATABASE "${db}" WITH (FORCE)`);
  await admin.end();
}
