import "dotenv/config";
import { startDocumentsWorker } from "./worker.js";

const worker = await startDocumentsWorker();
console.log(`Documents worker ${worker.workerId} started.`);

const shutdown = async () => {
  await worker.stop();
  process.exit(0);
};
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
