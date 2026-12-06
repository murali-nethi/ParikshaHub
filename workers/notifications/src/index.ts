import "dotenv/config";
import { startNotificationsWorker } from "./worker.js";

const worker = await startNotificationsWorker();
console.log(`Notifications worker ${worker.workerId} started.`);
const shutdown = async () => { await worker.stop(); process.exit(0); };
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
