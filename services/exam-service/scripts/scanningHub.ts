import "dotenv/config";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

const [scanHubId, batchId, batchIndexInput, batchSizeInput, scanId, qrInput, filePath, responsesPath] = process.argv.slice(2);
const batchIndex = Number(batchIndexInput);
const batchSize = Number(batchSizeInput);
if (!scanHubId || !batchId || !Number.isInteger(batchIndex) || !Number.isInteger(batchSize) || !scanId || !qrInput || !filePath) {
  console.error("Usage: npm run simulate:scan -- <hub-id> <batch-id> <item-index> <batch-size> <scan-id> <qr-token-or-url> <sheet-file> [responses-json]");
  process.exit(2);
}
const apiUrl = (process.env.EXAM_API_URL ?? "http://localhost:4102").replace(/\/$/, "");
const operatorKey = process.env.EXAM_OPERATOR_KEY;
if (!operatorKey) throw new Error("EXAM_OPERATOR_KEY is not configured.");
const bytes = await readFile(filePath);
if (bytes.length < 1 || bytes.length > 50 * 1024 * 1024) throw new Error("A simulated scan must be between 1 byte and 50 MiB.");
const extension = extname(filePath).toLowerCase();
const contentType = extension === ".pdf" ? "application/pdf" : extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : extension === ".png" ? "image/png" : "";
if (!contentType) throw new Error("Use a PDF, JPEG, or PNG answer sheet.");
const responses = responsesPath ? JSON.parse(await readFile(responsesPath, "utf8")) : undefined;
if (responses !== undefined && (!Array.isArray(responses) || responses.length !== 150 || responses.some((answer) => answer !== null && typeof answer !== "string"))) throw new Error("The responses JSON must contain exactly 150 strings or null values.");
const qrToken = qrInput.includes("/") ? new URL(qrInput).pathname.split("/").filter(Boolean).at(-1)! : qrInput;
const chunkBytes = Math.min(10 * 1024 * 1024, Math.max(1024, Number(process.env.SCAN_CHUNK_BYTES ?? 1024 * 1024)));
const chunkSize = chunkBytes;
const expectedParts = Math.ceil(bytes.length / chunkSize);
if (expectedParts > 64) throw new Error("The scan needs too many parts; increase SCAN_CHUNK_BYTES.");
const headers = { "content-type": "application/json", "x-exam-operator-key": operatorKey };
const request = async (path: string, init: RequestInit = {}) => {
  const response = await fetch(`${apiUrl}${path}`, { ...init, headers: { ...headers, ...init.headers } });
  const data = await response.json().catch(() => ({})) as Record<string, any>;
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path} returned ${response.status}: ${JSON.stringify(data)}`);
  return data;
};
const examCode = process.env.EXAM_CODE ?? "SRE-2026";
await request("/internal/scanning-hub/batches", { method: "POST", body: JSON.stringify({ scanHubId, batchId, examCode, expectedSheets: batchSize }) });
const created = await request("/internal/scanning-hub/uploads", { method: "POST", body: JSON.stringify({ scanHubId, scanId, batchId, batchIndex, batchSize, examCode, qrToken, expectedSha256: createHash("sha256").update(bytes).digest("hex"), expectedSize: bytes.length, chunkSize, expectedParts, contentType, ...(responses ? { responses } : {}) }) });
const uploadId = created.upload.id as string;
const current = await request(`/internal/scanning-hub/uploads/${uploadId}`);
for (const partNumber of current.upload.missingParts as number[]) {
  const start = (partNumber - 1) * chunkBytes;
  const part = bytes.subarray(start, Math.min(start + chunkBytes, bytes.length));
  const response = await fetch(`${apiUrl}/internal/scanning-hub/uploads/${uploadId}/chunks/${partNumber}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "x-exam-operator-key": operatorKey }, body: part });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Chunk ${partNumber} returned ${response.status}: ${JSON.stringify(result)}`);
}
const completed = await request(`/internal/scanning-hub/uploads/${uploadId}/complete`, { method: "POST", body: "{}" });
console.log(JSON.stringify({ scanHubId, batchId, batchIndex, scanId, uploadId, status: completed.status, applicationId: created.upload.applicationId, objectKey: completed.objectKey, reviewId: completed.reviewId ?? null }, null, 2));
