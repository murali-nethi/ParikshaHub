import { app } from "./app.js";
import { Pool } from "pg";
import { startEventRuntime } from "@parikshahub/events";
import { prisma } from "./db.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 5000 });
const events = await startEventRuntime({ pool, source: "candidate-service", publishTypes: ["ApplicationSubmitted", "PaymentConfirmed"] });
app.get("/ready", async (_req, res) => {
  try { await pool.query("SELECT 1"); res.status(events.status.connected ? 200 : 503).json({ events: events.status }); }
  catch { res.sendStatus(503); }
});
const port = Number(process.env.PORT ?? 4101);
const server = app.listen(port, () => console.log(`candidate-service listening on port ${port}`));
async function stop() { server.close(); await events.stop(); await pool.end(); await prisma.$disconnect(); }
process.once("SIGTERM", () => void stop()); process.once("SIGINT", () => void stop());
