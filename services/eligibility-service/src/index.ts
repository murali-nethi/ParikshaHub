import "dotenv/config";
import express from "express";
import { Pool } from "pg";
import { startEventRuntime } from "@parikshahub/events";
import { handleEligibilityEvent } from "./handler.js";

if (!process.env.ELIGIBILITY_DATABASE_URL) throw new Error("ELIGIBILITY_DATABASE_URL is required");
const pool = new Pool({ connectionString: process.env.ELIGIBILITY_DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
const runtime = await startEventRuntime({ pool, source: "eligibility-service", consume: "eligibility", handler: handleEligibilityEvent, publishTypes: ["ApplicantEligible"] });
const app = express();
app.get("/health", (_req, res) => res.json({ status: "ok", service: "eligibility-service" }));
app.get("/ready", async (_req, res) => {
  try { await pool.query("SELECT 1"); res.status(runtime.status.connected ? 200 : 503).json({ database: "ok", events: runtime.status }); }
  catch { res.status(503).json({ database: "unavailable" }); }
});
app.get("/internal/eligibility/:applicationId", async (req, res) => {
  if (!process.env.EXAM_OPERATOR_KEY || req.header("x-exam-operator-key") !== process.env.EXAM_OPERATOR_KEY) return res.sendStatus(401);
  if (!/^[0-9a-f-]{36}$/i.test(String(req.params.applicationId))) return res.sendStatus(400);
  try {
    const result = await pool.query('SELECT "applicationId", "policyVersion", "eligibleAt", (snapshot IS NOT NULL) AS "applicationReceived", ("paymentId" IS NOT NULL) AS "paymentReceived" FROM "Eligibility" WHERE "applicationId"=$1', [req.params.applicationId]);
    return result.rowCount ? res.json(result.rows[0]) : res.sendStatus(404);
  } catch { return res.sendStatus(503); }
});
const server = app.listen(Number(process.env.PORT ?? 4103), () => console.log("eligibility-service listening"));
async function stop() { server.close(); await runtime.stop(); await pool.end(); }
process.once("SIGTERM", () => void stop()); process.once("SIGINT", () => void stop());
