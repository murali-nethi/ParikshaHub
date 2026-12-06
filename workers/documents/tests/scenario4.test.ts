import { spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import dotenv from "dotenv";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../services/exam-service/generated/prisma/client.js";
import { PrismaPg as CandidatePrismaPg } from "@prisma/adapter-pg";
import { PrismaClient as CandidatePrismaClient } from "../../../services/candidate-service/generated/prisma/client.js";
import { Pool } from "pg";
import { startDocumentsWorker } from "../src/worker.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../../services/exam-service/.env") });
dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../../services/candidate-service/.env") });

const dbUrl = process.env.EXAM_DATABASE_URL ?? "postgresql://pariksha:pariksha@localhost:5432/parikshahub_exam?schema=public";
const pool = new Pool({ connectionString: dbUrl, max: 5 });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
const candidatePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const candidatePrisma = new CandidatePrismaClient({ adapter: new CandidatePrismaPg(candidatePool) });
const endpoint = process.env.MINIO_ENDPOINT ?? "http://localhost";
const s3 = new S3Client({ endpoint: endpoint.startsWith("http") ? `${endpoint}:${process.env.MINIO_PORT ?? "9000"}` : `http://${endpoint}:${process.env.MINIO_PORT ?? "9000"}`, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY ?? "pariksha", secretAccessKey: process.env.MINIO_SECRET_KEY ?? "pariksha-local-only" } });
const bucket = process.env.MINIO_BUCKET ?? "parikshahub";
const examCode = `SCENARIO4-${randomUUID().slice(0, 8)}`;
const shiftId = `${examCode}-SHIFT1`;
const cardCount = 104; // Crosses the 100-card batch boundary.
const applicantIds = Array.from({ length: cardCount }, () => randomUUID());
const photoKeys = applicantIds.map((id) => `test-photos/scenario4/${id}.png`);
const pdfKeys: string[] = [];
const server = createServer();
const candidateServer = createServer();
const key = process.env.EXAM_OPERATOR_KEY ?? "parikshahub-local-exam-operator-key";
const candidateId = randomUUID();
let baseUrl = "";
let centreShiftId = "";
let runId = "";
let killedProcess: ChildProcess | undefined;
let secondWorker: Awaited<ReturnType<typeof startDocumentsWorker>> | undefined;

before(async () => {
  const { app } = await import("../../../services/exam-service/src/app.js");
  server.on("request", app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  process.env.EXAM_SERVICE_URL = baseUrl;
  const { app: candidateApp } = await import("../../../services/candidate-service/src/app.js");
  candidateServer.on("request", candidateApp);
  candidateServer.listen(0, "127.0.0.1");
  await once(candidateServer, "listening");
  try { await s3.send(new HeadBucketCommand({ Bucket: bucket })); }
  catch { await s3.send(new CreateBucketCommand({ Bucket: bucket })); }
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: photoKeys[0]!, Body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWysAAAAASUVORK5CYII=", "base64"), ContentType: "image/png" }));
  const centre = await prisma.centre.findUniqueOrThrow({ where: { code: "CTR-001" } });
  await prisma.examShift.create({ data: { id: shiftId, examCode, dayNumber: 1, shiftNumber: 1 } });
  centreShiftId = (await prisma.centreShift.create({ data: { centreId: centre.id, shiftId, totalSeats: 200 } })).id;
  await prisma.applicant.createMany({ data: applicantIds.map((applicationId, index) => ({ id: applicationId, applicationId, examCode, submittedAt: new Date(Date.now() + index), candidateId: randomUUID(), fullName: `Scenario Four Candidate ${index + 1}`, photoObjectKey: photoKeys[0], photoVersion: 1 })) });
  await prisma.seatAssignment.createMany({ data: applicantIds.map((applicationId, index) => ({ examCode, applicationId, centreShiftId, seatNumber: index + 1, preferenceRank: 1, accessibilityCategory: "STANDARD" })) });
  await candidatePrisma.candidate.create({ data: { id: candidateId, name: "Scenario Four Candidate 1", email: `scenario4-${candidateId}@example.test`, passwordHash: "unused-test-hash" } });
  await candidatePrisma.application.create({ data: { id: applicantIds[0]!, candidateId, examId: "SRE-2026", status: "PAYMENT_CONFIRMED" } });
});

after(async () => {
  if (killedProcess && killedProcess.exitCode === null && killedProcess.signalCode === null) killedProcess.kill("SIGKILL");
  await secondWorker?.stop();
  if (runId) await prisma.admitCardGenerationRun.deleteMany({ where: { id: runId } });
  await prisma.admitCard.deleteMany({ where: { applicationId: { in: applicantIds } } });
  await prisma.seatAssignment.deleteMany({ where: { applicationId: { in: applicantIds } } });
  await prisma.applicantPreference.deleteMany({ where: { applicantId: { in: applicantIds } } });
  await prisma.applicant.deleteMany({ where: { applicationId: { in: applicantIds } } });
  await candidatePrisma.application.deleteMany({ where: { id: applicantIds[0]! } });
  await candidatePrisma.candidate.deleteMany({ where: { id: candidateId } });
  if (centreShiftId) await prisma.centreShift.deleteMany({ where: { id: centreShiftId } });
  await prisma.examShift.deleteMany({ where: { id: shiftId } });
  for (const key of [...photoKeys, ...pdfKeys]) await s3.send(new (await import("@aws-sdk/client-s3")).DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => undefined);
  s3.destroy();
  server.close();
  await once(server, "close");
  candidateServer.close();
  await once(candidateServer, "close");
  await prisma.$disconnect();
  await candidatePrisma.$disconnect();
  await pool.end();
  await candidatePool.end();
});

test("Scenario 4: a killed mid-batch worker resumes without gaps or duplicate cards", { timeout: 120_000 }, async () => {
  const response = await fetch(`${baseUrl}/admit-cards/generate`, { method: "POST", headers: { "content-type": "application/json", "x-exam-operator-key": key }, body: JSON.stringify({ examCode }) });
  assert.equal(response.status, 202);
  const data = await response.json() as { run: { id: string; totalCards: number; totalJobs: number } };
  runId = data.run.id;
  assert.equal(data.run.totalCards, cardCount);
  assert.equal(data.run.totalJobs, Math.ceil(cardCount / 100));

  const workerOptions = { examServiceUrl: baseUrl, operatorKey: key, s3, minioBucket: bucket, rabbitUrl: process.env.RABBITMQ_URL };
  const childPath = resolve(dirname(fileURLToPath(import.meta.url)), "kill-worker.fixture.ts");
  killedProcess = spawn(process.execPath, ["--import", "tsx", childPath], {
    env: { ...process.env, EXAM_SERVICE_URL: baseUrl, KILL_TEST_WORKER_ID: `scenario4-killed-${randomUUID()}` },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  killedProcess.stderr?.on("data", chunk => process.stderr.write(chunk));
  const checkpoint = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Worker did not reach two committed cards")), 30000);
    killedProcess!.once("message", () => { clearTimeout(timer); resolve(); });
    killedProcess!.once("error", reject);
    killedProcess!.once("exit", code => { clearTimeout(timer); reject(new Error(`Worker exited before kill: ${code}`)); });
  });
  await checkpoint;
  const beforeKill = await prisma.admitCard.findMany({ where: { applicationId: { in: applicantIds }, status: "READY" } });
  assert.equal(beforeKill.length, 2);
  const inFlightCard = await prisma.admitCard.findFirstOrThrow({ where: { applicationId: { in: applicantIds }, status: "PROCESSING" } });
  const inFlightObject = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `admit-cards/${examCode}/${inFlightCard.applicationId}/v1.pdf` }));
  const inFlightHash = createHash("sha256").update(await inFlightObject.Body!.transformToByteArray()).digest("hex");
  const exit = once(killedProcess, "exit");
  assert.equal(killedProcess.kill("SIGKILL"), true);
  const [code, signal] = await exit;
  assert.ok(code !== 0 || signal, "Worker must be forcibly terminated, not gracefully stopped");
  const leased = await prisma.admitCardBatchJob.findFirstOrThrow({ where: { runId, status: "PROCESSING" } });
  assert.equal(leased.status, "PROCESSING", "Kill leaves durable work leased and unfinished");

  secondWorker = await startDocumentsWorker({ ...workerOptions, workerId: `scenario4-recovery-${randomUUID()}`, retryDelayMs: 5000 });
  const deadline = Date.now() + 75_000;
  while (Date.now() < deadline) {
    const run = await prisma.admitCardGenerationRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status === "COMPLETED") break;
    await delay(500);
  }
  const run = await prisma.admitCardGenerationRun.findUniqueOrThrow({ where: { id: runId } });
  assert.equal(run.status, "COMPLETED");
  const cards = await prisma.admitCard.findMany({ where: { applicationId: { in: applicantIds } }, orderBy: { applicationId: "asc" } });
  assert.equal(cards.length, cardCount);
  assert.equal(cards.find(card => card.applicationId === inFlightCard.applicationId)?.sha256, inFlightHash, "Upload-before-commit recovery must reuse the exact PDF bytes");
  for (const prior of beforeKill) assert.equal(cards.find(c => c.applicationId === prior.applicationId)?.sha256, prior.sha256, "Previously committed PDFs remain unchanged");
  assert.ok(cards.every((card) => card.status === "READY" && card.objectKey && card.sha256));
  assert.equal(new Set(cards.map((card) => card.applicationId)).size, cardCount);
  assert.equal(new Set(cards.map((card) => card.objectKey)).size, cardCount);
  for (const card of cards) {
    const objectKey = card.objectKey!;
    pdfKeys.push(objectKey);
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
    const bytes = Buffer.from(await object.Body!.transformToByteArray());
    assert.equal(bytes.subarray(0, 5).toString("ascii"), "%PDF-");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), card.sha256);
  }
  const statusResponse = await fetch(`${baseUrl}/internal/admit-cards/${applicantIds[0]}`, { headers: { "x-exam-operator-key": key } });
  assert.equal(statusResponse.status, 200);
  assert.equal((await statusResponse.json() as { card: { status: string } }).card.status, "READY");
  const candidateAddress = candidateServer.address();
  assert.ok(candidateAddress && typeof candidateAddress !== "string");
  const token = jwt.sign({ sub: candidateId }, process.env.JWT_SECRET!, { expiresIn: "1h", issuer: "parikshahub" });
  const candidateResponse = await fetch(`http://127.0.0.1:${candidateAddress.port}/admit-cards/${applicantIds[0]}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(candidateResponse.status, 200);
  const candidateCard = await candidateResponse.json() as { status: string; downloadUrl: string };
  assert.equal(candidateCard.status, "READY");
  const download = await fetch(candidateCard.downloadUrl);
  assert.equal(download.status, 200);
  assert.equal((await download.arrayBuffer()).byteLength > 100, true);
});
