import "dotenv/config";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { startScoringWorker } from "../../../workers/scoring/src/worker.js";

const server = createServer(app);
const examCode = `S10-${randomUUID().slice(0, 8)}`;
const districtId = `D-${randomUUID().slice(0, 8)}`;
const applicationIds = Array.from({ length: 4 }, () => randomUUID());
const candidateIds = Array.from({ length: 4 }, () => randomUUID());
const shiftIds = [`${examCode}-A`, `${examCode}-B`];
const operatorKey = process.env.EXAM_OPERATOR_KEY ?? "parikshahub-local-exam-operator-key";
let baseUrl = "";
let worker: Awaited<ReturnType<typeof startScoringWorker>>;

before(async () => {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string"); baseUrl = `http://127.0.0.1:${address.port}`;
  await prisma.district.create({ data: { id: districtId, name: "Scenario 10 District" } });
  await prisma.examShift.createMany({ data: shiftIds.map((id, index) => ({ id, examCode, dayNumber: 1, shiftNumber: index + 1 })) });
  const centre = await prisma.centre.create({ data: { code: `S10-${randomUUID().slice(0, 6)}`, name: "Scenario 10 Centre", districtId } });
  const slots = await Promise.all(shiftIds.map((shiftId) => prisma.centreShift.create({ data: { centreId: centre.id, shiftId, totalSeats: 200 } })));
  await prisma.applicant.createMany({ data: applicationIds.map((applicationId, index) => ({ id: applicationId, applicationId, examCode, submittedAt: new Date(), candidateId: candidateIds[index]!, fullName: `Scenario 10 Candidate ${index + 1}`, dateOfBirth: new Date(Date.UTC(1980 + index, 0, 1)) })) });
  await prisma.seatAssignment.createMany({ data: applicationIds.map((applicationId, index) => ({ examCode, applicationId, centreShiftId: slots[index < 2 ? 0 : 1]!.id, seatNumber: index % 2 + 1, preferenceRank: 1, accessibilityCategory: "STANDARD" })) });
  for (let index = 0; index < applicationIds.length; index++) {
    const applicationId = applicationIds[index]!;
    const responses: (string | null)[] = Array(150).fill(index < 2 ? "A" : "C");
    if (index === 0) responses[0] = "B";
    if (index === 2) responses[4] = "B";
    const digest = String(index + 1).padStart(64, "0");
    const upload = await prisma.answerSheetUpload.create({ data: { scanHubId: `s10hub${index}`, scanId: `s10scan${index}`, examCode, applicationId, cardVersion: 1, expectedSha256: digest, actualSha256: digest, expectedSize: 100, receivedSize: 100, chunkSize: 100, expectedParts: 1, contentType: "application/pdf", responses, status: "INGESTED", objectKey: `scenario10/${applicationId}.pdf` } });
    await prisma.answerSheet.create({ data: { applicationId, uploadId: upload.id, examCode, cardVersion: 1, sha256: digest, sizeBytes: 100, objectKey: upload.objectKey!, responses, status: "INGESTED" } });
  }
  worker = await startScoringWorker({ workerId: `scenario10-${randomUUID()}`, retryDelayMs: Number(process.env.SCORING_RETRY_DELAY_MS ?? 5000) });
});

after(async () => {
  await worker?.stop();
  const runs = await prisma.scoringRun.findMany({ where: { examCode }, select: { id: true } });
  await prisma.resultPublication.deleteMany({ where: { examCode } });
  await prisma.scoringRun.deleteMany({ where: { id: { in: runs.map((run) => run.id) } } });
  await prisma.answerKeyVersion.deleteMany({ where: { examCode } });
  const sheets = await prisma.answerSheet.findMany({ where: { applicationId: { in: applicationIds } }, select: { uploadId: true } });
  await prisma.answerSheet.deleteMany({ where: { applicationId: { in: applicationIds } } });
  await prisma.answerSheetUpload.deleteMany({ where: { id: { in: sheets.map((sheet) => sheet.uploadId) } } });
  await prisma.seatAssignment.deleteMany({ where: { applicationId: { in: applicationIds } } });
  await prisma.applicant.deleteMany({ where: { applicationId: { in: applicationIds } } });
  const centre = await prisma.centre.findFirst({ where: { districtId } });
  if (centre) { await prisma.centreShift.deleteMany({ where: { centreId: centre.id } }); await prisma.centre.delete({ where: { id: centre.id } }); }
  await prisma.examShift.deleteMany({ where: { id: { in: shiftIds } } });
  await prisma.district.delete({ where: { id: districtId } });
  server.close(); await once(server, "close"); await prisma.$disconnect();
});

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { "content-type": "application/json", "x-exam-operator-key": operatorKey }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() as any };
}

async function waitForRun(runId: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await call(`/internal/scoring/runs/${runId}`);
    if (result.data.run.status === "COMPLETED") return result.data.run;
    if (result.data.run.status === "FAILED") assert.fail(`Scoring failed: ${result.data.run.lastError}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`Scoring run ${runId} timed out.`);
}

test("Scenario 10: revise three answers and drop one, then re-score every sheet and explain mark changes", async () => {
  const initialQuestions = Array.from({ length: 150 }, () => ({ acceptedAnswers: ["A"], dropped: false }));
  const firstKey = await call("/internal/answer-keys", "POST", { examCode, shiftId: shiftIds[0], revisionReason: "Initial approved key.", createdBy: "scenario10", questions: initialQuestions });
  assert.equal(firstKey.response.status, 201);
  assert.equal((await call(`/internal/answer-keys/${firstKey.data.answerKey.id}/publish`, "POST", {})).response.status, 200);
  assert.equal((await call("/internal/scoring/runs", "POST", { examCode })).response.status, 409, "Missing shift paper must block scoring");
  const otherQuestions = Array.from({ length: 150 }, () => ({ acceptedAnswers: ["C"], dropped: false }));
  const otherKey = await call("/internal/answer-keys", "POST", { examCode, shiftId: shiftIds[1], revisionReason: "Distinct shift paper", createdBy: "scenario10", questions: otherQuestions });
  assert.equal(otherKey.response.status, 201);
  assert.equal((await call(`/internal/answer-keys/${otherKey.data.answerKey.id}/publish`, "POST", {})).response.status, 200);
  const firstRunResponse = await call("/internal/scoring/runs", "POST", { examCode }); assert.equal(firstRunResponse.response.status, 202);
  const firstRun = await waitForRun(firstRunResponse.data.run.id);
  const firstScores = await prisma.scoreResult.findMany({ where: { scoringRunId: firstRun.id }, orderBy: { applicationId: "asc" } });
  assert.equal(firstScores.length, 4);
  const firstByApplicant = new Map(firstScores.map((score) => [score.applicationId, score]));
  assert.equal(Number(firstByApplicant.get(applicationIds[0]!)!.rawMarks), 148.75);
  assert.equal(firstByApplicant.get(applicationIds[1]!)!.meritRank, 1);
  assert.equal(firstByApplicant.get(applicationIds[3]!)!.meritRank, 2, "equal marks and wrong counts are ordered by earlier date of birth");
  assert.ok(firstScores.every((score) => score.normalizedMarks !== null && score.shiftMean !== null && score.overallStdDev !== null));

  const revisedQuestions = structuredClone(initialQuestions);
  revisedQuestions[0] = { acceptedAnswers: ["B"], dropped: false };
  revisedQuestions[1] = { acceptedAnswers: ["B"], dropped: false };
  revisedQuestions[2] = { acceptedAnswers: ["B"], dropped: false };
  revisedQuestions[3] = { acceptedAnswers: ["A"], dropped: true };
  const revision = await call("/internal/answer-keys", "POST", { examCode, shiftId: shiftIds[0], revisionReason: "Post-review correction.", createdBy: "scenario10", questions: revisedQuestions, changeReasons: [1, 2, 3, 4].map((questionNumber) => ({ questionNumber, reason: questionNumber === 4 ? "Question text was ambiguous; award all candidates." : `Verified answer correction for question ${questionNumber}.` })) });
  assert.equal(revision.response.status, 201);
  assert.equal(revision.data.answerKey.changes.length, 4);
  assert.equal((await call(`/internal/answer-keys/${revision.data.answerKey.id}/publish`, "POST", {})).response.status, 200);
  const revisedRunResponse = await call("/internal/scoring/runs", "POST", { examCode }); assert.equal(revisedRunResponse.response.status, 202);
  const revisedRun = await waitForRun(revisedRunResponse.data.run.id);
  assert.equal(revisedRun.previousRunId, firstRun.id);
  const revisedScores = await prisma.scoreResult.findMany({ where: { scoringRunId: revisedRun.id }, orderBy: { applicationId: "asc" } });
  assert.equal(revisedScores.length, 4, "all scanned candidates were re-scored");
  for (const score of revisedScores) assert.equal(score.keyVersionId, score.shiftId === shiftIds[0] ? revision.data.answerKey.id : otherKey.data.answerKey.id);
  const changed = revisedScores.find((score) => score.applicationId === applicationIds[0])!;
  assert.equal(Number(changed.rawChange), -1.25);
  assert.equal((changed.questionChanges as any[]).length, 3);
  assert.match(changed.markChangeExplanation!, /Verified answer correction for question 1/);
  assert.match(changed.markChangeExplanation!, /Verified answer correction for question 3/);
  assert.equal(revisedScores.filter(score => score.shiftId === shiftIds[0]).every(score => score.droppedCount === 1), true);
  assert.equal(revisedScores.filter(score => score.shiftId === shiftIds[1]).every(score => score.droppedCount === 0), true);
  const merit = await call(`/internal/scoring/runs/${revisedRun.id}/merit-list?limit=10`);
  assert.equal(merit.response.status, 200); assert.equal(merit.data.total, 4);
  const candidate = await call(`/internal/scoring/results/${applicationIds[0]}?examCode=${examCode}`);
  assert.equal(candidate.response.status, 200); assert.equal(candidate.data.score.answerKeyVersion, 2);
  assert.match(candidate.data.score.markChangeExplanation, /Normalized marks changed/);
  for (const keyId of [revision.data.answerKey.id, otherKey.data.answerKey.id]) assert.equal((await call(`/internal/answer-keys/${keyId}/finalize`, "POST", { finalizedBy: "scenario10" })).response.status, 200);
  const publication = await call("/internal/results/publications", "POST", { scoringRunId: revisedRun.id, scheduledAt: new Date(Date.now() - 1000).toISOString(), createdBy: "scenario10" });
  assert.equal(publication.response.status, 201);
  await call("/internal/results/publications/process-due", "POST", {});
  const published = await call(`/internal/results/publications/${publication.data.publication.id}/results`);
  assert.equal(published.response.status, 200);
  for (const entry of published.data.entries) assert.equal(entry.answerKeyVersion, applicationIds.indexOf(entry.applicationId) < 2 ? 2 : 1, "Published row must name its own shift key, not the run's representative key");
  const normalization = revisedRun.normalization;
  assert.equal(normalization.version, "zscore-population-v1");
  assert.equal(normalization.overall.n, 4);
  for (const score of revisedScores) {
    const shift = normalization.shifts[score.shiftId];
    const expected = shift.sd === 0 || normalization.overall.sd === 0 ? normalization.overall.mean : ((Number(score.rawMarks) - shift.mean) / shift.sd) * normalization.overall.sd + normalization.overall.mean;
    assert.equal(Number(score.normalizedMarks), Math.round(expected * 100) / 100);
  }
  const savedFirst = await prisma.scoreResult.findMany({ where: { scoringRunId: firstRun.id }, orderBy: { applicationId: "asc" } });
  assert.deepEqual(savedFirst, firstScores, "Revision must preserve original scores");
  otherQuestions[4] = { acceptedAnswers: ["B", "C"], dropped: false };
  const multiKey = await call("/internal/answer-keys", "POST", { examCode, shiftId: shiftIds[1], revisionReason: "Two accepted answers", createdBy: "scenario10", questions: otherQuestions, changeReasons: [{ questionNumber: 5, reason: "Both options accepted" }] });
  assert.equal(multiKey.response.status, 201);
  await call(`/internal/answer-keys/${multiKey.data.answerKey.id}/publish`, "POST", {});
  const zeroRun = await call("/internal/scoring/runs", "POST", { examCode });
  const zero = await waitForRun(zeroRun.data.run.id);
  assert.equal(zero.normalization.shifts[shiftIds[1]!].sd, 0);
  const zeroScores = await prisma.scoreResult.findMany({ where: { scoringRunId: zero.id, shiftId: shiftIds[1] } });
  assert.ok(zeroScores.every(score => Number(score.rawMarks) === 150));
  assert.ok(zeroScores.every(score => Number(score.normalizedMarks) === Math.round(zero.normalization.overall.mean * 100) / 100));
});
