import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { prisma } from "./db.js";
import { validateAnswerKey, type KeyQuestionChange, type QuestionKey } from "./scoringLogic.js";

const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const keyQuestionsSchema = z.array(z.object({ acceptedAnswers: z.array(z.string().trim().min(1).max(12)).max(8), dropped: z.boolean() })).length(150);

export function createScoringRouter(requireOperator: RequestHandler) {
  const router = Router();
  router.use(requireOperator);

  router.post("/internal/answer-keys", asyncRoute(async (req, res) => {
    const body = z.object({
      examCode: z.string().trim().min(1).max(40),
      shiftId: z.string().trim().min(1).max(60).default("*"),
      revisionReason: z.string().trim().min(1).max(1000),
      createdBy: z.string().trim().min(1).max(100),
      questions: keyQuestionsSchema,
      changeReasons: z.array(z.object({ questionNumber: z.number().int().min(1).max(150), reason: z.string().trim().min(1).max(500) })).max(150).default([]),
    }).parse(req.body);
    try { validateAnswerKey(body.questions as QuestionKey[]); }
    catch (error) { return res.status(400).json({ error: (error as Error).message }); }
    if (new Set(body.changeReasons.map((change) => change.questionNumber)).size !== body.changeReasons.length) return res.status(400).json({ error: "Each changed question must have one change reason." });
    const created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${body.examCode}))`;
      if (body.shiftId !== "*" && !(await tx.examShift.findFirst({ where: { id: body.shiftId, examCode: body.examCode } }))) throw Object.assign(new Error("Shift does not belong to this exam."), { status: 400 });
      if (body.shiftId === "*" && await tx.answerKeyVersion.count({ where: { examCode: body.examCode, shiftId: { not: "*" } } })) throw Object.assign(new Error("Specify shiftId when this exam uses distinct shift papers."), { status: 400 });
      const previous = await tx.answerKeyVersion.findFirst({ where: { examCode: body.examCode, shiftId: body.shiftId, status: "PUBLISHED" }, orderBy: { version: "desc" } });
      const oldQuestions = previous ? previous.questions as unknown as QuestionKey[] : [];
      const reasons = new Map(body.changeReasons.map((change) => [change.questionNumber, change.reason]));
      const changes: (KeyQuestionChange & { previousAcceptedAnswers: string[] | null; previousDropped: boolean | null; acceptedAnswers: string[]; dropped: boolean })[] = [];
      for (let index = 0; index < body.questions.length; index++) {
        const current = body.questions[index]!;
        const old = oldQuestions[index];
        const changed = !old || old.dropped !== current.dropped || JSON.stringify([...old.acceptedAnswers].sort()) !== JSON.stringify([...current.acceptedAnswers].sort());
        if (!changed) continue;
        const reason = reasons.get(index + 1);
        if (old && !reason) throw Object.assign(new Error(`Question ${index + 1} changed without an explanation.`), { status: 400 });
        changes.push({ questionNumber: index + 1, reason: reason ?? body.revisionReason, previousAcceptedAnswers: old?.acceptedAnswers ?? null, previousDropped: old?.dropped ?? null, acceptedAnswers: current.acceptedAnswers, dropped: current.dropped });
      }
      if (previous && changes.length === 0) throw Object.assign(new Error("The revised key does not change any answers."), { status: 400 });
      const version = await tx.answerKeyVersion.aggregate({ where: { examCode: body.examCode, shiftId: body.shiftId }, _max: { version: true } });
      return tx.answerKeyVersion.create({ data: { examCode: body.examCode, shiftId: body.shiftId, version: (version._max.version ?? 0) + 1, revisionReason: body.revisionReason, createdBy: body.createdBy, questions: body.questions, changes } });
    }, { timeout: 30_000, maxWait: 10_000 });
    return res.status(201).json({ answerKey: created });
  }));

  router.post("/internal/answer-keys/:keyId/publish", asyncRoute(async (req, res) => {
    const keyId = String(req.params.keyId);
    const result = await prisma.$transaction(async (tx) => {
      const key = await tx.answerKeyVersion.findUnique({ where: { id: keyId } });
      if (!key) return null;
      if (key.status === "PUBLISHED") return key;
      if (key.status !== "DRAFT") throw Object.assign(new Error("Only a draft answer key can be published."), { status: 409 });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key.examCode}))`;
      const latest = await tx.answerKeyVersion.findFirst({ where: { examCode: key.examCode, shiftId: key.shiftId, status: "PUBLISHED" }, orderBy: { version: "desc" } });
      if (latest && latest.version > key.version) throw Object.assign(new Error("A newer key version is already published."), { status: 409 });
      await tx.answerKeyVersion.updateMany({ where: { examCode: key.examCode, shiftId: key.shiftId, status: "PUBLISHED" }, data: { status: "RETIRED" } });
      return tx.answerKeyVersion.update({ where: { id: key.id }, data: { status: "PUBLISHED", publishedAt: new Date() } });
    });
    if (!result) return res.status(404).json({ error: "Answer key not found." });
    return res.json({ answerKey: result });
  }));

  router.post("/internal/answer-keys/:keyId/finalize", asyncRoute(async (req, res) => {
    const keyId = z.string().uuid().parse(req.params.keyId);
    const { finalizedBy } = z.object({ finalizedBy: z.string().trim().min(1).max(100) }).parse(req.body);
    const answerKey = await prisma.$transaction(async tx => {
      const key = await tx.answerKeyVersion.findUniqueOrThrow({ where: { id: keyId } });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key.examCode}))`;
      const current = await tx.answerKeyVersion.findUniqueOrThrow({ where: { id: keyId } });
      if (current.status !== "PUBLISHED") throw Object.assign(new Error("Only the current published key can be finalized."), { status: 409 });
      if (current.isFinal) return current;
      return tx.answerKeyVersion.update({ where: { id: keyId }, data: { isFinal: true, finalizedAt: new Date(), finalizedBy } });
    });
    return res.json({ answerKey });
  }));

  router.get("/internal/answer-keys", asyncRoute(async (req, res) => {
    const examCode = z.string().trim().min(1).max(40).parse(req.query.examCode);
    const includeQuestions = req.query.includeQuestions === "true";
    const answerKeys = await prisma.answerKeyVersion.findMany({ where: { examCode }, orderBy: { version: "desc" }, select: { id: true, examCode: true, shiftId: true, version: true, status: true, isFinal: true, finalizedAt: true, finalizedBy: true, revisionReason: true, createdBy: true, publishedAt: true, createdAt: true, changes: true, ...(includeQuestions ? { questions: true } : {}) } });
    return res.json({ answerKeys });
  }));

  router.post("/internal/scoring/runs", asyncRoute(async (req, res) => {
    const body = z.object({ examCode: z.string().trim().min(1).max(40), answerKeyVersion: z.number().int().positive().optional() }).parse(req.body);
    const run = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${body.examCode}))`;
      const active = await tx.scoringRun.findFirst({ where: { examCode: body.examCode, status: { in: ["PENDING", "PUBLISHED", "PROCESSING", "FINALIZING"] } }, select: { id: true } });
      if (active) throw Object.assign(new Error(`Scoring run ${active.id} is already active for this exam.`), { status: 409 });
      const keys = await tx.answerKeyVersion.findMany({ where: { examCode: body.examCode, status: "PUBLISHED", ...(body.answerKeyVersion ? { version: body.answerKeyVersion } : {}) }, orderBy: { version: "desc" } });
      const shifts = await tx.$queryRaw<{ shiftId: string }[]>`SELECT DISTINCT c."shiftId" FROM "AnswerSheet" s JOIN "SeatAssignment" a ON a."applicationId"=s."applicationId" AND a."examCode"=s."examCode" JOIN "CentreShift" c ON c.id=a."centreShiftId" WHERE s."examCode"=${body.examCode} AND s.status IN ('INGESTED','ACCEPTED')`;
      const manifest: Record<string, string> = {};
      const shiftSpecific = keys.some(key => key.shiftId !== "*");
      for (const { shiftId } of shifts) {
        const selected = keys.find(key => key.shiftId === shiftId) ?? (!shiftSpecific ? keys.find(key => key.shiftId === "*") : undefined);
        if (!selected) throw Object.assign(new Error(`No published answer key for shift ${shiftId}.`), { status: 409 });
        manifest[shiftId] = selected.id;
      }
      const key = keys.find(key => Object.values(manifest).includes(key.id));
      if (!key) throw Object.assign(new Error("No published answer key exists for the requested exam and version."), { status: 409 });
      const missing = await tx.$queryRaw<{ applicationId: string }[]>`SELECT s."applicationId"
        FROM "AnswerSheet" s
        LEFT JOIN "SeatAssignment" seat ON seat."applicationId" = s."applicationId" AND seat."examCode" = s."examCode"
        WHERE s."examCode" = ${body.examCode} AND s."status" IN ('INGESTED'::"AnswerSheetStatus", 'ACCEPTED'::"AnswerSheetStatus")
          AND (s."responses" IS NULL OR CASE WHEN jsonb_typeof(s."responses") = 'array' THEN jsonb_array_length(s."responses") ELSE 0 END <> 150 OR seat."id" IS NULL)
        LIMIT 10`;
      if (missing.length) throw Object.assign(new Error(`Some answer sheets have no 150-answer OMR read or no seat assignment: ${missing.map((row) => row.applicationId).join(", ")}`), { status: 409 });
      const totalSheets = await tx.answerSheet.count({ where: { examCode: body.examCode, status: { in: ["INGESTED", "ACCEPTED"] } } });
      if (!totalSheets) throw Object.assign(new Error("No ingested answer sheets are available for scoring."), { status: 409 });
      const previous = await tx.scoringRun.findFirst({ where: { examCode: body.examCode, status: "COMPLETED" }, orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }], select: { id: true } });
      return tx.scoringRun.create({ data: { examCode: body.examCode, keyVersionId: key.id, keyManifest: manifest, previousRunId: previous?.id, totalSheets } });
    }, { timeout: 30_000, maxWait: 10_000 });
    return res.status(202).json({ run });
  }));

  router.get("/internal/scoring/runs", asyncRoute(async (req, res) => {
    const examCode = req.query.examCode ? z.string().trim().min(1).max(40).parse(req.query.examCode) : undefined;
    const runs = await prisma.scoringRun.findMany({ where: examCode ? { examCode } : {}, orderBy: [{ createdAt: "desc" }], take: 100, include: { keyVersion: { select: { version: true } }, _count: { select: { results: true } } } });
    return res.json({ runs });
  }));

  router.get("/internal/scoring/runs/:runId", asyncRoute(async (req, res) => {
    const run = await prisma.scoringRun.findUnique({ where: { id: String(req.params.runId) }, include: { keyVersion: { select: { version: true, status: true, revisionReason: true } }, _count: { select: { results: true } } } });
    if (!run) return res.status(404).json({ error: "Scoring run not found." });
    return res.json({ run, scoredSheets: run._count.results });
  }));

  router.get("/internal/scoring/runs/:runId/merit-list", asyncRoute(async (req, res) => {
    const runId = String(req.params.runId);
    const run = await prisma.scoringRun.findUnique({ where: { id: runId }, select: { status: true, examCode: true } });
    if (!run) return res.status(404).json({ error: "Scoring run not found." });
    if (run.status !== "COMPLETED") return res.status(409).json({ error: "The merit list is available only after scoring completes.", status: run.status });
    const page = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const [entries, total] = await Promise.all([
      prisma.scoreResult.findMany({ where: { scoringRunId: runId }, orderBy: { meritRank: "asc" }, skip: page.offset, take: page.limit, include: { applicant: { select: { fullName: true, dateOfBirth: true } }, answerSheet: { select: { sha256: true, objectKey: true } }, keyVersion: { select: { version: true } } } }),
      prisma.scoreResult.count({ where: { scoringRunId: runId } }),
    ]);
    return res.json({ runId, examCode: run.examCode, total, entries });
  }));

  router.get("/internal/scoring/results/:applicationId", asyncRoute(async (req, res) => {
    const examCode = z.string().trim().min(1).max(40).parse(req.query.examCode);
    const score = await prisma.scoreResult.findFirst({ where: { applicationId: String(req.params.applicationId), examCode, scoringRun: { status: "COMPLETED" } }, orderBy: { createdAt: "desc" }, include: { keyVersion: { select: { version: true, shiftId: true } }, scoringRun: { include: { keyVersion: { select: { version: true } } } }, answerSheet: { select: { sha256: true } } } });
    if (!score) return res.status(404).json({ error: "Published score not found." });
    return res.json({ score: { applicationId: score.applicationId, examCode: score.examCode, rawMarks: score.rawMarks, normalizedMarks: score.normalizedMarks, meritRank: score.meritRank, correctCount: score.correctCount, wrongCount: score.wrongCount, blankCount: score.blankCount, droppedCount: score.droppedCount, answerKeyVersion: score.keyVersion.version, shiftId: score.shiftId, normalizationVersion: score.scoringRun.normalizationVersion, normalization: score.scoringRun.normalization, scoringRunId: score.scoringRunId, rawChange: score.rawChange, normalizedChange: score.normalizedChange, priorMeritRank: score.priorMeritRank, questionChanges: score.questionChanges, markChangeExplanation: score.markChangeExplanation, answerSheetSha256: score.answerSheet.sha256 } });
  }));

  return router;
}
