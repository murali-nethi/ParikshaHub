import "dotenv/config";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { after, before, test } from "node:test";
import { CreateBucketCommand, DeleteObjectCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { prisma } from "../src/db.js";
import { app } from "../src/app.js";
import { minioBucket, s3 } from "../src/objectStore.js";

const server = createServer(app);
const examCode = `SCAN-${randomUUID().slice(0, 8)}`;
const applicationIds = [randomUUID(), randomUUID(), randomUUID()];
const candidateIds = [randomUUID(), randomUUID(), randomUUID()];
const scanHubId = `HUB-${randomUUID().slice(0, 8)}`;
const replayHubId = `HUB-${randomUUID().slice(0, 8)}`;
const batchIds: string[] = [];
let baseUrl = "";
const key = process.env.EXAM_OPERATOR_KEY ?? "parikshahub-local-exam-operator-key";
const secret = process.env.ADMIT_CARD_QR_SECRET ?? "parikshahub-local-qr-secret-only";
const sourcePdf = Buffer.from("%PDF-1.4\nScenario 7 answer sheet scan fixture\n%%EOF\n", "ascii");
const differentPdf = Buffer.from("%PDF-1.4\nConflicting scan fixture\n%%EOF\n", "ascii");

before(async () => {
  try { await s3.send(new HeadBucketCommand({ Bucket: minioBucket })); }
  catch { await s3.send(new CreateBucketCommand({ Bucket: minioBucket })); }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  await prisma.applicant.createMany({ data: applicationIds.map((applicationId, index) => ({ id: applicationId, applicationId, examCode, submittedAt: new Date(), candidateId: candidateIds[index]!, fullName: `Scan Candidate ${index + 1}` })) });
  await prisma.admitCard.createMany({ data: applicationIds.map((applicationId) => ({ applicationId, examCode, status: "READY", cardVersion: 1, photoVersion: 0, objectKey: `test-admit-cards/${applicationId}.pdf`, sha256: "a".repeat(64), generatedAt: new Date() })) });
});

after(async () => {
  const uploads = await prisma.answerSheetUpload.findMany({ where: { OR: [{ scanHubId }, { scanHubId: replayHubId }, { batchId: { in: batchIds } }] }, include: { chunks: true } });
  const keys = [...new Set(uploads.flatMap((upload) => [upload.objectKey, ...upload.chunks.map((chunk) => chunk.objectKey)].filter((value): value is string => Boolean(value))))];
  await prisma.answerSheetReview.deleteMany({ where: { uploadId: { in: uploads.map((upload) => upload.id) } } });
  await prisma.answerSheet.deleteMany({ where: { applicationId: { in: applicationIds } } });
  await prisma.answerSheetUpload.deleteMany({ where: { id: { in: uploads.map((upload) => upload.id) } } });
  await prisma.answerSheetBatch.deleteMany({ where: { batchId: { in: batchIds } } });
  await prisma.admitCard.deleteMany({ where: { applicationId: { in: applicationIds } } });
  await prisma.applicant.deleteMany({ where: { applicationId: { in: applicationIds } } });
  for (const objectKey of keys) await s3.send(new DeleteObjectCommand({ Bucket: minioBucket, Key: objectKey })).catch(() => undefined);
  server.close();
  await once(server, "close");
  await prisma.$disconnect();
  s3.destroy();
});

function signedToken(applicationId: string, cardVersion = 1, valid = true) {
  const payload = Buffer.from(JSON.stringify({ applicationId, cardVersion })).toString("base64url");
  const signature = createHmac("sha256", valid ? secret : "incorrect-scan-secret").update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

async function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("x-exam-operator-key", key);
  if (init.body && typeof init.body === "string") headers.set("content-type", "application/json");
  const response = await fetch(`${baseUrl}${path}`, { ...init, headers });
  return { response, data: await response.json().catch(() => ({})) as Record<string, any> };
}

async function begin(scanId: string, applicationId: string, bytes: Buffer, token = signedToken(applicationId), parts = 1, batchId = `batch-${scanId}`, batchIndex = 1, batchSize = 1, hubId = scanHubId) {
  if (!batchIds.includes(batchId)) batchIds.push(batchId);
  const manifest = await call("/internal/scanning-hub/batches", { method: "POST", body: JSON.stringify({ scanHubId: hubId, batchId, examCode, expectedSheets: batchSize }) });
  assert.ok([200, 201].includes(manifest.response.status));
  const chunkSize = Math.ceil(bytes.length / parts);
  const result = await call("/internal/scanning-hub/uploads", { method: "POST", body: JSON.stringify({ scanHubId: hubId, scanId, batchId, batchIndex, batchSize, examCode, qrToken: token, expectedSha256: createHash("sha256").update(bytes).digest("hex"), expectedSize: bytes.length, chunkSize, expectedParts: parts, contentType: "application/pdf" }) });
  assert.ok([200, 201].includes(result.response.status));
  return result.data.upload.id as string;
}

async function putPart(uploadId: string, partNumber: number, bytes: Buffer) {
  return call(`/internal/scanning-hub/uploads/${uploadId}/chunks/${partNumber}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes) });
}

test("Scenario 7: a hub resumes a batch and cross-hub replays ingest each answer sheet once", async () => {
  const batchId = `batch-${randomUUID()}`;
  batchIds.push(batchId);
  const batchManifest = await call("/internal/scanning-hub/batches", { method: "POST", body: JSON.stringify({ scanHubId, batchId, examCode, expectedSheets: 2 }) });
  assert.equal(batchManifest.response.status, 201);
  const firstScanId = `scan-${randomUUID()}`;
  const uploadId = await begin(firstScanId, applicationIds[0]!, sourcePdf, undefined, 2, batchId, 1, 2);
  const midpoint = Math.ceil(sourcePdf.length / 2);
  const firstPart = sourcePdf.subarray(0, midpoint);
  const secondPart = sourcePdf.subarray(midpoint);
  // Real connection interruption before the declared body is complete: no partial chunk can commit.
  await new Promise<void>((resolve) => {
    const interrupted = httpRequest(`${baseUrl}/internal/scanning-hub/uploads/${uploadId}/chunks/1`, { method: "PUT", headers: { "x-exam-operator-key": key, "content-type": "application/octet-stream", "content-length": firstPart.length } });
    interrupted.on("error", () => resolve());
    interrupted.flushHeaders();
    interrupted.write(firstPart.subarray(0, 3));
    setTimeout(() => interrupted.destroy(new Error("simulated hub connection loss")), 50);
  });
  assert.equal(await prisma.answerSheetChunk.count({ where: { uploadId } }), 0);
  assert.equal((await putPart(uploadId, 1, firstPart)).response.status, 201);
  const duplicates = await Promise.all(Array.from({ length: 6 }, () => putPart(uploadId, 1, firstPart)));
  assert.ok(duplicates.every(result => result.response.status === 200 && result.data.duplicate));
  const repeatPart = duplicates[0]!;
  assert.equal(repeatPart.response.status, 200);
  assert.equal(repeatPart.data.duplicate, true);
  assert.equal((await putPart(uploadId, 1, Buffer.alloc(firstPart.length, 0x41))).response.status, 409);
  assert.equal(await begin(`resumed-${randomUUID()}`, applicationIds[0]!, sourcePdf, undefined, 2, batchId, 1, 2, replayHubId), uploadId, "Another hub must attach to the persisted batch item.");
  const resumed = await call(`/internal/scanning-hub/uploads/${uploadId}`);
  assert.deepEqual(resumed.data.upload.missingParts, [2]);
  assert.equal((await call(`/internal/scanning-hub/uploads/${uploadId}/complete`, { method: "POST", body: "{}" })).response.status, 409);
  const simultaneousParts = await Promise.all(Array.from({ length: 6 }, () => putPart(uploadId, 2, secondPart)));
  assert.equal(simultaneousParts.filter(result => result.response.status === 201).length, 1);
  assert.ok(simultaneousParts.every(result => [200, 201].includes(result.response.status)));
  const ingested = await call(`/internal/scanning-hub/uploads/${uploadId}/complete`, { method: "POST", body: "{}" });
  assert.equal(ingested.response.status, 201);
  assert.equal(ingested.data.status, "INGESTED");
  assert.equal((await call(`/internal/scanning-hub/uploads/${uploadId}/complete`, { method: "POST", body: "{}" })).data.status, "INGESTED");

  const secondUploadId = await begin(`scan-${randomUUID()}`, applicationIds[1]!, sourcePdf, undefined, 1, batchId, 2, 2);
  assert.equal((await putPart(secondUploadId, 1, sourcePdf)).response.status, 201);
  assert.equal((await call(`/internal/scanning-hub/uploads/${secondUploadId}/complete`, { method: "POST", body: "{}" })).data.status, "INGESTED");
  const batchStatus = await call(`/internal/scanning-hub/batches/${batchId}`);
  assert.equal(batchStatus.data.batch.status, "COMPLETED");
  assert.equal(batchStatus.data.ingestedSheets, 2);
  for (let replay = 0; replay < 2; replay++) {
    const replayOne = await begin(`repeat-one-${randomUUID()}`, applicationIds[0]!, sourcePdf, undefined, 2, batchId, 1, 2, replayHubId);
    const replayTwo = await begin(`repeat-two-${randomUUID()}`, applicationIds[1]!, sourcePdf, undefined, 1, batchId, 2, 2, replayHubId);
    assert.equal(replayOne, uploadId);
    assert.equal(replayTwo, secondUploadId);
    assert.equal((await call(`/internal/scanning-hub/uploads/${replayOne}/complete`, { method: "POST", body: "{}" })).data.status, "INGESTED");
    assert.equal((await call(`/internal/scanning-hub/uploads/${replayTwo}/complete`, { method: "POST", body: "{}" })).data.status, "INGESTED");
  }
  assert.equal(await prisma.answerSheet.count({ where: { applicationId: { in: applicationIds.slice(0, 2) } } }), 2, "Replaying the same batch from another hub must not ingest additional sheets.");

  const duplicateId = await begin(`duplicate-${randomUUID()}`, applicationIds[0]!, sourcePdf);
  assert.equal((await putPart(duplicateId, 1, sourcePdf)).response.status, 201);
  const duplicate = await call(`/internal/scanning-hub/uploads/${duplicateId}/complete`, { method: "POST", body: "{}" });
  assert.equal(duplicate.data.status, "DUPLICATE");
  assert.equal(await prisma.answerSheet.count({ where: { applicationId: applicationIds[0] } }), 1);

  const conflictId = await begin(`conflict-${randomUUID()}`, applicationIds[0]!, differentPdf);
  assert.equal((await putPart(conflictId, 1, differentPdf)).response.status, 201);
  const conflict = await call(`/internal/scanning-hub/uploads/${conflictId}/complete`, { method: "POST", body: "{}" });
  assert.equal(conflict.response.status, 202);
  assert.equal(conflict.data.status, "REVIEW");
  const reviewList = await call("/internal/answer-sheets/reviews?status=OPEN");
  const caseRecord = reviewList.data.reviews.find((item: any) => item.id === conflict.data.reviewId);
  assert.ok(caseRecord);
  assert.match(caseRecord.reason, /different answer sheet/i);
  const rejected = await call(`/internal/answer-sheets/reviews/${conflict.data.reviewId}/decision`, { method: "POST", body: JSON.stringify({ decision: "REJECTED", reviewerId: "reviewer-scenario7", notes: "Keep the first verified scan." }) });
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.data.review.status, "REJECTED");

  const unverifiedId = await begin(`unverified-${randomUUID()}`, applicationIds[2]!, sourcePdf, signedToken(applicationIds[2]!, 1, false));
  assert.equal((await putPart(unverifiedId, 1, sourcePdf)).response.status, 201);
  const unverified = await call(`/internal/scanning-hub/uploads/${unverifiedId}/complete`, { method: "POST", body: "{}" });
  assert.equal(unverified.data.status, "REVIEW");
  const accepted = await call(`/internal/answer-sheets/reviews/${unverified.data.reviewId}/decision`, { method: "POST", body: JSON.stringify({ decision: "ACCEPTED", reviewerId: "reviewer-scenario7", applicationId: applicationIds[2], notes: "Matched to the attendance register." }) });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.data.sheet.status, "ACCEPTED");
  assert.equal((await prisma.answerSheet.findUniqueOrThrow({ where: { applicationId: applicationIds[2] } })).status, "ACCEPTED");
});
