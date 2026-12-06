import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pool } from "pg";
import { parse } from "dotenv";
import amqp from "amqplib";
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand, DeleteBucketCommand } from "@aws-sdk/client-s3";

const root = resolve(import.meta.dirname, "..");
const readEnv = name => { try { return parse(readFileSync(resolve(root, `services/${name}-service/.env`))); } catch { return {}; } };
const local = { ...readEnv("candidate"), ...readEnv("exam") };
const selected = (process.argv.find(v => v.startsWith("--scenario="))?.split("=")[1] ?? process.env.npm_config_scenario ?? "1,2,4,7,10").split(",");
console.log(`Selected mandatory scenarios: ${selected.join(", ")}`);
const files = { 1: "services/candidate-service/tests/scenario1.test.ts", 2: "services/exam-service/tests/scenario2.test.ts", 4: "workers/documents/tests/scenario4.test.ts", 7: "services/exam-service/tests/scenario7.test.ts", 10: "services/exam-service/tests/scenario10.test.ts" };
if (selected.some(n => !files[n]) || new Set(selected).size !== selected.length) throw new Error("Choose distinct scenarios from 1,2,4,7,10 using --scenario=1,4");
const prefix = `parikshahub_mandatory_${randomBytes(6).toString("hex")}`;
const base = new URL(process.env.ARCH_TEST_ADMIN_URL ?? local.DATABASE_URL ?? "postgresql://pariksha:pariksha@localhost:5432/postgres");
base.pathname = "/postgres"; base.search = "";
const admin = new Pool({ connectionString: base.toString(), connectionTimeoutMillis: 5000 });
const env = { ...local, ...process.env, WORK_QUEUE_NAMESPACE: prefix, MINIO_BUCKET: prefix.replaceAll("_", "-"), EXAM_OPERATOR_KEY: "mandatory-test-only", JWT_SECRET: "mandatory-test-only-secret", ADMIT_CARD_QR_SECRET: "mandatory-qr-only", DOCUMENTS_RETRY_DELAY_MS: "5000", SCORING_RETRY_DELAY_MS: "1000", RABBITMQ_URL: process.env.RABBITMQ_URL ?? local.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672" };
env.SCENARIO2_PERSISTED_COUNT = process.argv.find(v => v.startsWith("--applicants="))?.split("=")[1] ?? process.env.SCENARIO2_PERSISTED_COUNT ?? "2000";
const created = [];
const report = { startedAt: new Date().toISOString(), namespace: prefix, scenarios: [], scope: "isolated database/HTTP/broker/object-store fixtures; allocation includes persisted cohort selected by --applicants and a separate 900000-applicant in-memory benchmark; worker-kill case uses 104 PDFs" };
function run(file, args, cwd = root) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [file, ...args], { cwd, env, stdio: "inherit" });
    child.once("error", fail); child.once("exit", code => code === 0 ? done() : fail(new Error(`Command exited ${code}`)));
  });
}
try {
  for (const service of ["candidate", "exam"]) {
    const db = `${prefix}_${service}`;
    if (!/^parikshahub_mandatory_[a-f0-9]+_(candidate|exam)$/.test(db)) throw new Error("Unsafe test database name");
    await admin.query(`CREATE DATABASE "${db}"`); created.push(db);
    const url = new URL(base); url.pathname = `/${db}`;
    env[service === "candidate" ? "DATABASE_URL" : "EXAM_DATABASE_URL"] = url.toString();
  }
  for (const service of ["candidate", "exam"]) {
    await run(resolve(root, "node_modules/prisma/build/index.js"), ["migrate", "deploy"], resolve(root, `services/${service}-service`));
    await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["prisma/seed.ts"], resolve(root, `services/${service}-service`));
  }
  for (const scenario of selected) {
    const start = Date.now();
    try {
      await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", files[scenario]]);
      if (scenario === "2") await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", "services/exam-service/tests/allocation.property.test.ts"]);
      if (scenario === "2") await run(resolve(root, "node_modules/tsx/dist/cli.mjs"), ["--test", "services/exam-service/tests/scenario2.persisted.test.ts"]);
      report.scenarios.push({ scenario: Number(scenario), status: "passed", elapsedMs: Date.now() - start, ...(scenario === "2" ? { persistedApplicants: Number(env.SCENARIO2_PERSISTED_COUNT) } : {}) });
    }
    catch (error) { report.scenarios.push({ scenario: Number(scenario), status: "failed", elapsedMs: Date.now() - start }); throw error; }
  }
} finally {
  report.completedAt = new Date().toISOString();
  mkdirSync(resolve(root, "docs/verification"), { recursive: true });
  writeFileSync(resolve(root, "docs/verification/mandatory-latest.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(resolve(root, `docs/verification/${prefix}.json`), JSON.stringify(report, null, 2) + "\n");
  // Delete only resources under this randomly generated test namespace, never development queues/data.
  try {
    const connection = await amqp.connect(env.RABBITMQ_URL); const channel = await connection.createChannel();
    for (const queue of ["documents.admit-cards", "documents.admit-cards.retry", "documents.admit-cards.dead", "scoring.runs", "scoring.runs.retry", "scoring.runs.dead"]) await channel.deleteQueue(`${prefix}.${queue}`);
    for (const exchange of ["documents.jobs", "documents.retry", "documents.dead", "scoring.jobs", "scoring.retry", "scoring.dead"]) await channel.deleteExchange(`${prefix}.${exchange}`);
    await channel.close(); await connection.close();
  } catch (error) { console.error("Test queue cleanup:", error.message); }
  const endpoint = env.MINIO_ENDPOINT ?? "http://localhost";
  const s3 = new S3Client({ endpoint: `${endpoint.startsWith("http") ? endpoint : `http://${endpoint}`}:${env.MINIO_PORT ?? 9000}`, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: env.MINIO_ACCESS_KEY ?? "pariksha", secretAccessKey: env.MINIO_SECRET_KEY ?? "pariksha-local-only" } });
  try {
    while (true) {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: env.MINIO_BUCKET }));
      if (!page.Contents?.length) break;
      await s3.send(new DeleteObjectsCommand({ Bucket: env.MINIO_BUCKET, Delete: { Objects: page.Contents.map(o => ({ Key: o.Key })) } }));
    }
    await s3.send(new DeleteBucketCommand({ Bucket: env.MINIO_BUCKET }));
  } catch (error) { if (error.name !== "NoSuchBucket") console.error("Test object cleanup:", error.message); }
  s3.destroy();
  for (const db of created) await admin.query(`DROP DATABASE "${db}" WITH (FORCE)`);
  await admin.end();
}
