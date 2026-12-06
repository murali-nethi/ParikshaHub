import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import jwt from "jsonwebtoken";
import { app as examApp } from "../src/app.js";
import { prisma as exam } from "../src/db.js";
import { app as candidateApp } from "../../candidate-service/src/app.js";
import { prisma as candidate } from "../../candidate-service/src/db.js";

if (!process.env.ARCH_TEST_NAMESPACE?.startsWith("parikshahub_arch_")) throw new Error("Use npm run test:publication (isolated databases)");
const examServer = createServer(examApp), candidateServer = createServer(candidateApp);
let examUrl = "", candidateUrl = "";
before(async () => {
  examServer.listen(0, "127.0.0.1"); candidateServer.listen(0, "127.0.0.1");
  await Promise.all([once(examServer, "listening"), once(candidateServer, "listening")]);
  examUrl = `http://127.0.0.1:${(examServer.address() as any).port}`;
  candidateUrl = `http://127.0.0.1:${(candidateServer.address() as any).port}`;
});
after(async () => { examServer.close(); candidateServer.close(); await Promise.all([exam.$disconnect(), candidate.$disconnect()]); });
async function call(base: string, path: string, body?: unknown, token?: string) {
  const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY!, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json().catch(() => ({})) as any };
}
async function fixture() {
  const examId = `PUB-${randomUUID().slice(0, 8)}`, shiftId = `${examId}-1`, districtId = randomUUID().slice(0, 8);
  await exam.district.create({ data: { id: districtId, name: "Publication fixture" } });
  await exam.examShift.create({ data: { id: shiftId, examCode: examId, dayNumber: 1, shiftNumber: 1 } });
  const centre = await exam.centre.create({ data: { code: examId, name: "Publication centre", districtId } });
  const slot = await exam.centreShift.create({ data: { centreId: centre.id, shiftId, totalSeats: 200 } });
  const ids = [randomUUID(), randomUUID()].sort();
  const candidateIds = [randomUUID(), randomUUID()];
  const sheets = [];
  for (const [index, id] of ids.entries()) {
    await candidate.candidate.create({ data: { id: candidateIds[index], name: "Publication candidate", email: `${randomUUID()}@example.test`, passwordHash: "unused", phone: "+919876543210" } });
    await candidate.application.create({ data: { id, candidateId: candidateIds[index]!, examId } });
    await exam.applicant.create({ data: { id, applicationId: id, examCode: examId, submittedAt: new Date(), candidateId: candidateIds[index]!, fullName: "Publication candidate" } });
    await exam.seatAssignment.create({ data: { applicationId: id, examCode: examId, centreShiftId: slot.id, seatNumber: index+1, preferenceRank: 1, accessibilityCategory: "STANDARD" } });
    const upload = await exam.answerSheetUpload.create({ data: { applicationId: id, scanHubId: "publication", scanId: id, examCode: examId, expectedSha256: "a".repeat(64), expectedSize: 100, chunkSize: 100, expectedParts: 1, contentType: "application/pdf", status: "INGESTED" } });
    sheets.push(await exam.answerSheet.create({ data: { applicationId: id, uploadId: upload.id, examCode: examId, cardVersion: 1, sha256: "a".repeat(64), sizeBytes: 100, objectKey: id, responses: Array(150).fill("A") } }));
  }
  const key = await exam.answerKeyVersion.create({ data: { examCode: examId, shiftId, version: 1, status: "PUBLISHED", questions: Array.from({length:150},()=>({acceptedAnswers:["A"],dropped:false})), changes: [], revisionReason: "Initial", createdBy: "test" } });
  const f = { examId, shiftId, ids, candidateIds, sheets, key, run: null as any, token: jwt.sign({ sub: candidateIds[0] }, process.env.JWT_SECRET!, { issuer: "parikshahub", expiresIn: "1h" }) };
  f.run = await nextRun(f);
  return f;
}
async function nextRun(f: any) {
  const run = await exam.scoringRun.create({ data: { examCode: f.examId, keyVersionId: f.key.id, keyManifest: { [f.shiftId]: f.key.id }, normalization: { version: "zscore-population-v1", overall: { n: 2 } }, status: "COMPLETED", totalSheets: 2, processedSheets: 2, completedAt: new Date(), previousRunId: f.run?.id } });
  for (const [index, id] of f.ids.entries()) await exam.scoreResult.create({ data: { scoringRunId: run.id, applicationId: id, answerSheetId: f.sheets[index].id, keyVersionId: f.key.id, examCode: f.examId, shiftId: f.shiftId, rawMarks: f.run ? 149 : 150, normalizedMarks: f.run ? 149 : 150, meritRank: index+1, correctCount: 150, wrongCount: 0, blankCount: 0, droppedCount: 0, questionChanges: [], markChangeExplanation: f.run ? "Corrected normalization" : "Initial result" } });
  return run;
}
async function finalize(f: any) { assert.equal((await call(examUrl, `/internal/answer-keys/${f.key.id}/finalize`, { finalizedBy: "test-reviewer" })).status, 200); }
const schedule = (f: any, when = new Date(Date.now()-1000).toISOString(), reason?: string) => call(examUrl, "/internal/results/publications", { scoringRunId: f.run.id, scheduledAt: when, createdBy: "test", ...(reason ? { revisionReason: reason } : {}) });
async function release(f: any, reason?: string) {
  const scheduled = await schedule(f, undefined, reason); assert.equal(scheduled.status, 201, JSON.stringify(scheduled.data));
  await call(examUrl, "/internal/results/publications/process-due", {});
  const p = await exam.resultPublication.findUniqueOrThrow({ where: { id: scheduled.data.publication.id } });
  assert.equal(p.status, "PUBLISHED", p.failureReason ?? "");
  const event = await exam.resultEventOutbox.findFirstOrThrow({ where: { publicationId: p.id } });
  const body = { eventId: event.id, publicationId: p.id, examId: f.examId, scoringRunId: f.run.id, publishedAt: p.publishedAt!.toISOString(), totalCount: 2, revision: p.revision, revisionReason: p.revisionReason };
  const page = await call(examUrl, `/internal/results/publications/${p.id}/results`);
  return { p, body, entries: page.data.entries };
}
const start = (r: any) => call(candidateUrl, "/internal/results/projections/start", r.body);
const page = (r: any, entries: any[], cursorBefore: string | null) => call(candidateUrl, `/internal/results/projections/${r.body.eventId}/page`, { entries, cursorBefore });
const complete = (r: any) => call(candidateUrl, `/internal/results/projections/${r.body.eventId}/complete`, {});
const visible = (f: any) => call(candidateUrl, "/results/me", undefined, f.token);

test("publication rejects provisional keys, incomplete scores, bad ranks, pending scans/reviews and old runs", async () => {
  const f = await fixture(); assert.equal((await schedule(f)).status, 409);
  await finalize(f);
  await exam.scoringRun.update({ where: { id: f.run.id }, data: { processedSheets: 1 } });
  assert.equal((await schedule(f)).status, 409);
  await exam.scoringRun.update({ where: { id: f.run.id }, data: { processedSheets: 2 } });
  const row = await exam.scoreResult.findFirstOrThrow({ where: { scoringRunId: f.run.id }, orderBy: { meritRank: "asc" } });
  await exam.scoreResult.update({ where: { id: row.id }, data: { normalizedMarks: null } }); assert.equal((await schedule(f)).status, 409);
  await exam.scoreResult.update({ where: { id: row.id }, data: { normalizedMarks: 150, meritRank: 2 } }); assert.equal((await schedule(f)).status, 409);
  await exam.scoreResult.update({ where: { id: row.id }, data: { meritRank: 1 } });
  await exam.scoreResult.delete({ where: { id: row.id } }); assert.equal((await schedule(f)).status, 409); await exam.scoreResult.create({ data: row });
  const review = await exam.answerSheetReview.create({ data: { uploadId: f.sheets[0]!.uploadId, reason: "Unresolved scan" } }); assert.equal((await schedule(f)).status, 409); await exam.answerSheetReview.delete({ where: { id: review.id } });
  await exam.answerSheetUpload.update({ where: { id: f.sheets[0]!.uploadId }, data: { status: "UPLOADING" } }); assert.equal((await schedule(f)).status, 409);
  await exam.answerSheetUpload.update({ where: { id: f.sheets[0]!.uploadId }, data: { status: "INGESTED" } });
  await nextRun(f); assert.equal((await schedule(f)).status, 409, "A superseded run cannot be scheduled");
  assert.equal(await exam.resultPublication.count({ where: { examCode: f.examId } }), 0);
});

test("future schedule stays hidden and release revalidates final keys and completeness", async () => {
  const f = await fixture(); await finalize(f);
  const future = new Date(Date.now()+2000).toISOString();
  const scheduled = await schedule(f, future); assert.equal(scheduled.status, 201);
  await call(examUrl, "/internal/results/publications/process-due", {});
  assert.equal(await exam.resultEventOutbox.count({ where: { publicationId: scheduled.data.publication.id } }), 0);
  assert.equal((await visible(f)).data.results.length, 0);
  // Simulate a key review withdrawing final approval after scheduling.
  await exam.answerKeyVersion.update({ where: { id: f.key.id }, data: { isFinal: false } });
  await new Promise(r => setTimeout(r, 2100));
  await call(examUrl, "/internal/results/publications/process-due", {});
  const blocked = await exam.resultPublication.findUniqueOrThrow({ where: { id: scheduled.data.publication.id } });
  assert.equal(blocked.status, "FAILED"); assert.match(blocked.failureReason!, /final key/);
  assert.equal(await exam.resultEventOutbox.count({ where: { publicationId: blocked.id } }), 0);
  const g = await fixture(); await finalize(g); const second = await schedule(g); assert.equal(second.status, 201);
  await exam.scoringRun.update({ where: { id: g.run.id }, data: { processedSheets: 1 } });
  await call(examUrl, "/internal/results/publications/process-due", {});
  assert.equal((await exam.resultPublication.findUniqueOrThrow({ where: { id: second.data.publication.id } })).status, "FAILED");
});

test("pages remain private, incomplete activation fails, whole revision activates once with idempotent pages", async () => {
  const f = await fixture(); await finalize(f); const r = await release(f);
  assert.equal((await start(r)).status, 200);
  assert.equal((await start({ ...r, body: { ...r.body, totalCount: 3 } })).status, 409);
  assert.equal((await page(r, [r.entries[0]], null)).status, 200);
  assert.equal((await visible(f)).data.results.length, 0);
  assert.equal((await call(candidateUrl, `/results/${f.ids[0]}`, undefined, f.token)).status, 404);
  assert.equal((await call(candidateUrl, "/internal/deliveries/due")).data.deliveries.filter((d: any) => d.dedupeKey.includes(r.p.id)).length, 0);
  assert.equal((await complete(r)).status, 409);
  const replay = await page(r, [r.entries[0]], null); assert.equal(replay.data.stale, true);
  assert.equal((await page(r, [r.entries[0]], r.entries[0].applicationId)).status, 409);
  assert.equal((await page(r, [r.entries[1]], r.entries[0].applicationId)).status, 200);
  assert.equal((await visible(f)).data.results.length, 0, "Even fully staged rows remain hidden until atomic activation");
  const completions = await Promise.all([complete(r), complete(r)]); assert.ok(completions.every(x => x.status === 200));
  const shown = (await visible(f)).data.results; assert.equal(shown.length, 1); assert.equal(shown[0].revision, 1);
  assert.equal(await candidate.publishedResult.count({ where: { publicationId: r.p.id } }), 2);
  assert.equal((await call(candidateUrl, "/internal/deliveries/due")).data.deliveries.filter((d: any) => d.dedupeKey.includes(r.p.id)).length, 6);
  const otherToken = jwt.sign({ sub: f.candidateIds[1] }, process.env.JWT_SECRET!, { issuer: "parikshahub", expiresIn: "1h" });
  assert.equal((await call(candidateUrl, `/results/${f.ids[0]}/history`, undefined, otherToken)).status, 404);
});

test("revisions preserve history, require reasons and cannot regress on delayed events", async () => {
  const f = await fixture(); await finalize(f); const old = await release(f); await start(old); await page(old, old.entries, null); await complete(old);
  f.run = await nextRun(f); assert.equal((await schedule(f)).status, 400);
  const next = await release(f, "Corrected normalization parameters"); assert.equal(next.p.revision, 2);
  await start(next); await page(next, [next.entries[0]], null);
  assert.equal((await visible(f)).data.results[0].revision, 1, "Keep the complete previous revision while copying the next");
  await page(next, [next.entries[1]], next.entries[0].applicationId); await complete(next);
  assert.equal((await visible(f)).data.results[0].revision, 2);
  await start(old); await page(old, old.entries, null); await complete(old);
  assert.equal((await visible(f)).data.results[0].revision, 2);
  const history = await call(candidateUrl, `/results/${f.ids[0]}/history`, undefined, f.token);
  assert.deepEqual(history.data.revisions.map((x: any) => x.revision), [2,1]);
  assert.equal(Number(history.data.revisions[1].normalizedMarks), 150);
  assert.equal(history.data.revisions[0].revisionReason, "Corrected normalization parameters");
  // Truly reversed arrival: a complete revision 4 arrives before unseen revision 3.
  f.run = await nextRun(f); const third = await release(f, "Third correction");
  f.run = await nextRun(f); const fourth = await release(f, "Fourth correction");
  for (const r of [fourth, third]) { await start(r); await page(r, r.entries, null); assert.equal((await complete(r)).status, 200); }
  assert.equal((await visible(f)).data.results[0].revision, 4);
});

test("candidate activation independently enforces the publication timestamp", async () => {
  const f = await fixture();
  const body = { eventId: randomUUID(), publicationId: randomUUID(), examId: f.examId, scoringRunId: f.run.id, publishedAt: new Date(Date.now()+3600000).toISOString(), totalCount: 2, revision: 1, revisionReason: "Future fixture" };
  const r = { body, entries: f.ids.map((applicationId, i) => ({ applicationId, candidateId: f.candidateIds[i], rawMarks: 150, normalizedMarks: 150, meritRank: i+1, correctCount: 150, wrongCount: 0, blankCount: 0, droppedCount: 0, priorRawMarks: null, rawChange: null, normalizedChange: null, priorMeritRank: null, markChangeExplanation: null, answerKeyVersion: 1 })) };
  await start(r); await page(r, r.entries, null);
  assert.equal((await complete(r)).status, 409); assert.equal((await visible(f)).data.results.length, 0);
});
