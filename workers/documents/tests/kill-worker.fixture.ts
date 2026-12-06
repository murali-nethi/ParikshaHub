import { startDocumentsWorker } from "../src/worker.js";

let count = 0;
await startDocumentsWorker({ workerId: process.env.KILL_TEST_WORKER_ID, onCardUploaded: async () => {
  count++;
  if (count === 3) {
    process.send?.({ checkpoint: "two-cards-committed-third-uploaded" });
    // Deterministic observation barrier only: parent kills this OS process while its delivery is unacked.
    await new Promise(() => {});
  }
} });
