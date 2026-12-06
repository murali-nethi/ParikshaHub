import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { Pool } from "pg";
import { parse } from "dotenv";

// Additive setup: no database reset, no existing environment file overwritten.
const root = resolve(import.meta.dirname, "..");
function envFor(service) {
  const path = resolve(root, `services/${service}-service/.env`);
  return existsSync(path) ? parse(readFileSync(path)) : {};
}
const candidate = envFor("candidate");
const base = process.env.DATABASE_URL ?? candidate.DATABASE_URL;
if (!base) throw new Error("Configure services/candidate-service/.env DATABASE_URL first.");
const eligibilityPath = resolve(root, "services/eligibility-service/.env");
if (!existsSync(eligibilityPath)) {
  const url = new URL(base); url.pathname = "/parikshahub_eligibility"; url.search = "";
  const values = { PORT: "4103", ELIGIBILITY_DATABASE_URL: process.env.ELIGIBILITY_DATABASE_URL ?? url.toString(), RABBITMQ_URL: candidate.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672", EXAM_OPERATOR_KEY: candidate.EXAM_OPERATOR_KEY ?? "parikshahub-local-exam-operator-key" };
  writeFileSync(eligibilityPath, Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n", { flag: "wx" });
}
const eligibility = { ...envFor("eligibility"), ...process.env };
const dbUrl = new URL(eligibility.ELIGIBILITY_DATABASE_URL);
const dbName = dbUrl.pathname.slice(1);
if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(dbName)) throw new Error("Unsupported database name");
dbUrl.pathname = "/postgres"; dbUrl.search = "";
const admin = new Pool({ connectionString: dbUrl.toString(), connectionTimeoutMillis: 5000 });
try {
  const found = await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [dbName]);
  if (!found.rowCount) await admin.query(`CREATE DATABASE "${dbName}"`);
} finally { await admin.end(); }
for (const service of ["candidate", "eligibility", "exam"]) {
  await new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve(root, "node_modules/prisma/build/index.js"), "migrate", "deploy"], { cwd: resolve(root, `services/${service}-service`), env: process.env, stdio: "inherit" });
    child.once("error", fail); child.once("exit", code => code === 0 ? done() : fail(new Error(`${service} migration failed`)));
  });
}
console.log("Event architecture databases are ready; existing data and environment files were preserved.");
