import "dotenv/config";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import amqp, { type Channel, type Connection } from "amqplib";
import { app as candidateApp } from "../../../services/candidate-service/src/app.js";
import { prisma as candidateDb } from "../../../services/candidate-service/src/db.js";
import { app as examApp } from "../../../services/exam-service/src/app.js";
import { prisma as examDb } from "../../../services/exam-service/src/db.js";
import { startNotificationsWorker } from "../src/worker.js";

const candidateServer = createServer(candidateApp);
const examServer = createServer(examApp);
const examId = `P7-${randomUUID().slice(0, 8)}`;
const districtId = `P7-${randomUUID().slice(0, 8)}`;
const applicationId = randomUUID();
const candidateEmail = `p7-${randomUUID()}@example.test`;
const candidatePhone = "+919876543210";
const shiftId = `${examId}-SHIFT1`;
const operatorKey = process.env.EXAM_OPERATOR_KEY ?? "parikshahub-local-exam-operator-key";
let candidateUrl = "";
let examUrl = "";
let candidateId = "";
let eventId = "";
let publicationId = "";
let worker: Awaited<ReturnType<typeof startNotificationsWorker>>;
let deadLetterProbeConnection: Connection | undefined;
let deadLetterProbeChannel: Channel | undefined;

before(async () => {
  candidateServer.listen(0, "127.0.0.1"); examServer.listen(0, "127.0.0.1");
  await Promise.all([once(candidateServer, "listening"), once(examServer, "listening")]);
  candidateUrl = `http://127.0.0.1:${(candidateServer.address() as any).port}`;
  examUrl = `http://127.0.0.1:${(examServer.address() as any).port}`;
  const registration = await fetch(`${candidateUrl}/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Phase Seven Candidate", email: candidateEmail, password: "phase-seven-password", dateOfBirth: "1990-06-15", phone: candidatePhone }) });
  assert.equal(registration.status, 201);
  const registered = await registration.json() as { candidate: { id: string }; token: string };
  candidateId = registered.candidate.id;
  await candidateDb.application.create({ data: { id: applicationId, candidateId, examId, status: "PAYMENT_CONFIRMED" } });

  await examDb.district.create({ data: { id: districtId, name: "Phase Seven District" } });
  await examDb.examShift.create({ data: { id: shiftId, examCode: examId, dayNumber: 1, shiftNumber: 1 } });
  await examDb.applicant.create({ data: { id: applicationId, applicationId, examCode: examId, candidateId, fullName: "Phase Seven Candidate", submittedAt: new Date(), dateOfBirth: new Date("1990-06-15T00:00:00.000Z") } });
  const centre = await examDb.centre.create({ data: { code: examId, name: "Publication centre", districtId } });
  const slot = await examDb.centreShift.create({ data: { centreId: centre.id, shiftId, totalSeats: 200 } });
  await examDb.seatAssignment.create({ data: { applicationId, examCode: examId, centreShiftId: slot.id, seatNumber: 1, preferenceRank: 1, accessibilityCategory: "STANDARD" } });
  const key = await examDb.answerKeyVersion.create({ data: { examCode: examId, version: 1, status: "PUBLISHED", isFinal: true, questions: Array.from({ length: 150 }, () => ({ acceptedAnswers: ["A"], dropped: false })), changes: [], revisionReason: "Approved key", createdBy: "phase7-test", publishedAt: new Date() } });
  const run = await examDb.scoringRun.create({ data: { examCode: examId, keyVersionId: key.id, keyManifest: { [shiftId]: key.id }, normalization: { version: "zscore-population-v1", overall: { n: 1 } }, status: "COMPLETED", totalSheets: 1, processedSheets: 1, completedAt: new Date() } });
  const digest = "c".repeat(64);
  const upload = await examDb.answerSheetUpload.create({ data: { scanHubId: `p7hub${randomUUID().slice(0, 8)}`, scanId: `p7scan${randomUUID().slice(0, 8)}`, examCode: examId, applicationId, cardVersion: 1, expectedSha256: digest, actualSha256: digest, expectedSize: 100, receivedSize: 100, chunkSize: 100, expectedParts: 1, contentType: "application/pdf", status: "INGESTED", objectKey: `phase7/${applicationId}.pdf` } });
  const sheet = await examDb.answerSheet.create({ data: { applicationId, uploadId: upload.id, examCode: examId, cardVersion: 1, sha256: digest, sizeBytes: 100, objectKey: upload.objectKey!, status: "INGESTED" } });
  await examDb.scoreResult.create({ data: { scoringRunId: run.id, applicationId, answerSheetId: sheet.id, keyVersionId: key.id, examCode: examId, shiftId, dateOfBirth: new Date("1990-06-15T00:00:00.000Z"), rawMarks: 120, normalizedMarks: 120, shiftMean: 120, shiftStdDev: 0, overallMean: 120, overallStdDev: 0, correctCount: 120, wrongCount: 10, blankCount: 20, droppedCount: 0, meritRank: 1, questionChanges: [], markChangeExplanation: "Initial score under answer key version 1." } });
  const scheduled = await fetch(`${examUrl}/internal/results/publications`, { method: "POST", headers: { "content-type": "application/json", "x-exam-operator-key": operatorKey }, body: JSON.stringify({ scoringRunId: run.id, scheduledAt: new Date(Date.now() - 1000).toISOString(), createdBy: "phase7-test" }) });
  assert.equal(scheduled.status, 201);
  publicationId = ((await scheduled.json()) as { publication: { id: string } }).publication.id;
  worker = await startNotificationsWorker({ workerId: `phase7-${randomUUID()}`, examServiceUrl: examUrl, candidateServiceUrl: candidateUrl, operatorKey, retryDelayMs: 100, pageSize: 10, pollIntervalMs: 50 });
  const outbox = await examDb.resultEventOutbox.findFirstOrThrow({ where: { publicationId } });
  eventId = outbox.id;
  // A separate retry fixture is deliberately rejected once by the SMS simulator.
  await candidateDb.notificationDelivery.create({ data: { dedupeKey: `phase7-retry:${publicationId}`, candidateId, applicationId, examId, publicationId, channel: "SMS", recipient: "fail-phase7-recipient", payload: { examId, applicationId, meritRank: 1 } } });
  void registered.token;
});

after(async () => {
  await worker?.stop();
  await deadLetterProbeChannel?.close().catch(() => undefined);
  await deadLetterProbeConnection?.close().catch(() => undefined);
  if (candidateId) {
    await candidateDb.notificationDelivery.deleteMany({ where: { candidateId } });
    await candidateDb.departmentDelivery.deleteMany({ where: { publicationId } });
    await candidateDb.simulatorReceipt.deleteMany({ where: { idempotencyKey: { contains: publicationId } } });
    await candidateDb.simulatorReceipt.deleteMany({ where: { recipient: "fail-phase7-recipient" } });
    await candidateDb.departmentReceipt.deleteMany({ where: { idempotencyKey: { startsWith: `department:${publicationId}:` } } });
    await candidateDb.resultRelease.deleteMany({ where: { examId } });
    await candidateDb.publishedResult.deleteMany({ where: { applicationId } });
    if (eventId) await candidateDb.resultProjection.deleteMany({ where: { eventId } });
    await candidateDb.application.deleteMany({ where: { id: applicationId } });
    await candidateDb.candidate.deleteMany({ where: { id: candidateId } });
  }
  if (publicationId) await examDb.resultPublication.deleteMany({ where: { id: publicationId } });
  const run = await examDb.scoringRun.findFirst({ where: { examCode: examId } });
  if (run) await examDb.scoringRun.delete({ where: { id: run.id } });
  await examDb.answerSheet.deleteMany({ where: { applicationId } });
  await examDb.answerSheetUpload.deleteMany({ where: { applicationId } });
  await examDb.seatAssignment.deleteMany({ where: { examCode: examId } });
  await examDb.centreShift.deleteMany({ where: { shiftId } });
  await examDb.centre.deleteMany({ where: { code: examId } });
  await examDb.applicant.deleteMany({ where: { applicationId } });
  await examDb.answerKeyVersion.deleteMany({ where: { examCode: examId } });
  await examDb.examShift.deleteMany({ where: { id: shiftId } });
  await examDb.district.deleteMany({ where: { id: districtId } });
  for (const server of [candidateServer, examServer]) if (server.listening) server.close();
  await Promise.all([once(candidateServer, "close"), once(examServer, "close")]).catch(() => undefined);
  await candidateDb.$disconnect(); await examDb.$disconnect();
});

async function callCandidate(path: string, body?: unknown, method = "GET", extraHeaders: Record<string, string> = {}) {
  const response = await fetch(`${candidateUrl}${path}`, { method, headers: { "content-type": "application/json", "x-exam-operator-key": operatorKey, ...extraHeaders }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json().catch(() => ({})) as any };
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
  assert.fail("Phase 7 integration condition timed out.");
}

test("Phase 7: scheduled results project independently, notify through simulators, retry and deduplicate", async () => {
  await waitUntil(async () => (await candidateDb.resultProjection.findUnique({ where: { eventId } }))?.status === "COMPLETED");
  await waitUntil(async () => (await candidateDb.notificationDelivery.findMany({ where: { candidateId } })).filter((item) => item.dedupeKey.startsWith(`result:${publicationId}:`)).every((item) => item.status === "DELIVERED") && await candidateDb.departmentDelivery.count({ where: { publicationId, status: "DELIVERED" } }) === 1);
  const result = await candidateDb.publishedResult.findUniqueOrThrow({ where: { applicationId_publicationId: { applicationId, publicationId } } });
  assert.equal(result.meritRank, 1);
  assert.equal(result.publicationId, publicationId);
  assert.equal(await candidateDb.departmentReceipt.count({ where: { idempotencyKey: { startsWith: `department:${publicationId}:` }, rowCount: 1 } }), 1);
  const channelRows = await candidateDb.notificationDelivery.findMany({ where: { applicationId, publicationId, dedupeKey: { startsWith: `result:${publicationId}:` } } });
  assert.deepEqual(new Set(channelRows.map((item) => item.channel)), new Set(["SMS", "WHATSAPP"]));

  const projection = await candidateDb.resultProjection.findUniqueOrThrow({ where: { eventId } });
  const replay = await callCandidate(`/internal/results/projections/start`, { eventId, publicationId, examId, scoringRunId: result.scoringRunId, publishedAt: result.publishedAt.toISOString(), totalCount: 1, revision: 1, revisionReason: "Initial final results" }, "POST");
  assert.equal(replay.response.status, 200);
  assert.equal(await candidateDb.notificationDelivery.count({ where: { dedupeKey: { startsWith: `result:${publicationId}:` } } }), 2, "replayed result events do not create duplicate notification jobs");

  await waitUntil(async () => (await candidateDb.notificationDelivery.findFirst({ where: { dedupeKey: `phase7-retry:${publicationId}` } }))?.status === "RETRYING", 5000);
  await candidateDb.notificationDelivery.update({ where: { dedupeKey: `phase7-retry:${publicationId}` }, data: { recipient: candidatePhone } });
  await waitUntil(async () => (await candidateDb.notificationDelivery.findUniqueOrThrow({ where: { dedupeKey: `phase7-retry:${publicationId}` } })).status === "DELIVERED", 15_000);
  const retried = await candidateDb.notificationDelivery.findUniqueOrThrow({ where: { dedupeKey: `phase7-retry:${publicationId}` } });
  assert.equal(retried.attempts, 2);
  const sms = channelRows.find((item) => item.channel === "SMS")!;
  const replayReceipt = await callCandidate("/internal/simulators/sms/deliver", { dedupeKey: sms.dedupeKey, recipient: sms.recipient, payload: sms.payload as Record<string, unknown> }, "POST");
  assert.equal(replayReceipt.response.status, 200);
  assert.equal(replayReceipt.data.duplicate, true);

  // A permanently failing provider is retried to DEAD and routed to the durable DLQ.
  deadLetterProbeConnection = await amqp.connect(process.env.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672");
  deadLetterProbeChannel = await deadLetterProbeConnection.createChannel();
  await deadLetterProbeChannel.assertQueue(((process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.dead-letter"), { durable: true });
  const deadQueueBefore = (await deadLetterProbeChannel.checkQueue(((process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.dead-letter"))).messageCount;
  const deadKey = `phase7-dead:${publicationId}`;
  await candidateDb.notificationDelivery.create({ data: { dedupeKey: deadKey, candidateId, applicationId, examId, publicationId, channel: "SMS", recipient: "fail-permanent-recipient", payload: { examId, applicationId, meritRank: 1 } } });
  await waitUntil(async () => {
    const delivery = await candidateDb.notificationDelivery.findUniqueOrThrow({ where: { dedupeKey: deadKey } });
    if (delivery.status === "RETRYING") await candidateDb.notificationDelivery.update({ where: { dedupeKey: deadKey }, data: { nextAttemptAt: new Date(0) } });
    return delivery.status === "DEAD";
  }, 20_000);
  await waitUntil(async () => (await deadLetterProbeChannel!.checkQueue(((process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.dead-letter"))).messageCount > deadQueueBefore, 5_000);
  const deadDelivery = await candidateDb.notificationDelivery.findUniqueOrThrow({ where: { dedupeKey: deadKey } });
  let deadLetterFound = false;
  for (let checked = 0; checked <= deadQueueBefore + 2; checked++) {
    const message = await deadLetterProbeChannel.get(((process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.dead-letter"), false);
    if (!message) break;
    const payload = JSON.parse(message.content.toString("utf8")) as { id?: string };
    if (payload.id === deadDelivery.id) {
      deadLetterProbeChannel.ack(message);
      deadLetterFound = true;
      break;
    }
    deadLetterProbeChannel.nack(message, false, true);
  }
  assert.equal(deadLetterFound, true, "the failed notification reaches the durable dead-letter queue");
  await candidateDb.notificationDelivery.delete({ where: { dedupeKey: deadKey } });

  // Replaying an unacknowledged outbox event stays idempotent at the result read model.
  await examDb.resultEventOutbox.update({ where: { id: eventId }, data: { publishedAt: null } });
  await waitUntil(async () => (await examDb.resultEventOutbox.findUniqueOrThrow({ where: { id: eventId } })).publishedAt !== null);
  assert.equal(await candidateDb.notificationDelivery.count({ where: { dedupeKey: { startsWith: `result:${publicationId}:` } } }), 2);

  const auth = await fetch(`${candidateUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: candidateEmail, password: "phase-seven-password" }) });
  const login = await auth.json() as { token: string };
  const visibleResults = await fetch(`${candidateUrl}/results/me`, { headers: { authorization: `Bearer ${login.token}` } });
  assert.equal(visibleResults.status, 200);
  assert.equal(((await visibleResults.json()) as { results: unknown[] }).results.length, 1);
  const forbidden = await fetch(`${candidateUrl}/results/${randomUUID()}`, { headers: { authorization: `Bearer ${login.token}` } });
  assert.equal(forbidden.status, 404);
  assert.equal(projection.status, "COMPLETED");
});
