import "dotenv/config";
import { app } from "./app.js";
import { Pool } from "pg";
import { startEventRuntime } from "@parikshahub/events";
import { handleApplicantEligible } from "./eligibilityEvents.js";
import { prisma } from "./db.js";

const pool = new Pool({ connectionString: process.env.EXAM_DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
const events = await startEventRuntime({ pool, source: "exam-service", consume: "exam", handler: handleApplicantEligible });
app.locals.eventStatus = events.status;
const port = Number(process.env.PORT ?? 4102);
const server = app.listen(port, () => console.log(`exam-service listening on port ${port}`));
async function stop() { server.close(); await events.stop(); await pool.end(); await prisma.$disconnect(); }
process.once("SIGTERM", () => void stop()); process.once("SIGINT", () => void stop());
