import "dotenv/config";
import { startScoringWorker } from "./worker.js";

const worker = await startScoringWorker();
console.log(`Scoring worker ${worker.workerId} started.`);
const shutdown = async () => { await worker.stop(); process.exit(0); };
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
