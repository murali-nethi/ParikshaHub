import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { prisma } from "./db.js";
import { validatePublication } from "./publicationSafety.js";

const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

export function createResultPublicationRouter(requireOperator: RequestHandler) {
  const router = Router();
  router.use(requireOperator);

  router.post("/internal/results/publications", asyncRoute(async (req, res) => {
    const body = z.object({ scoringRunId: z.string().uuid(), scheduledAt: z.iso.datetime(), createdBy: z.string().trim().min(1).max(100), revisionReason: z.string().trim().min(1).max(1000).optional() }).parse(req.body);
    const publication = await prisma.$transaction(async tx => {
      const source = await tx.scoringRun.findUnique({ where: { id: body.scoringRunId } });
      if (!source) throw Object.assign(new Error("Scoring run not found."), { status: 409 });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${source.examCode}))`;
      const existing = await tx.resultPublication.findUnique({ where: { scoringRunId: source.id } });
      if (existing) {
        if (existing.scheduledAt.toISOString() !== body.scheduledAt || existing.createdBy !== body.createdBy || (body.revisionReason && existing.revisionReason !== body.revisionReason)) throw Object.assign(new Error("Publication already has immutable schedule/revision metadata."), { status: 409 });
        return existing;
      }
      await validatePublication(tx, source.id);
      const previous = await tx.resultPublication.aggregate({ where: { examCode: source.examCode }, _max: { revision: true } });
      if (previous._max.revision && !body.revisionReason) throw Object.assign(new Error("A result revision requires an explanation."), { status: 400 });
      return tx.resultPublication.create({ data: { scoringRunId: source.id, examCode: source.examCode, scheduledAt: new Date(body.scheduledAt), createdBy: body.createdBy, revision: (previous._max.revision ?? 0) + 1, revisionReason: body.revisionReason ?? "Initial final results" } });
    }, { timeout: 60000, maxWait: 10000 });
    return res.status(201).json({ publication });
  }));

  router.get("/internal/results/publications", asyncRoute(async (req, res) => {
    const examCode = req.query.examCode ? z.string().min(1).max(40).parse(req.query.examCode) : undefined;
    const publications = await prisma.resultPublication.findMany({ where: { ...(examCode ? { examCode } : {}) }, orderBy: [{ scheduledAt: "desc" }, { createdAt: "desc" }], take: 100, include: { scoringRun: { select: { status: true, totalSheets: true } } } });
    return res.json({ publications });
  }));

  router.post("/internal/results/publications/process-due", asyncRoute(async (req, res) => {
    const { limit } = z.object({ limit: z.number().int().min(1).max(500).default(100) }).parse(req.body ?? {});
    const due = await prisma.resultPublication.findMany({ where: { status: "SCHEDULED", scheduledAt: { lte: new Date() } }, orderBy: [{ scheduledAt: "asc" }, { createdAt: "asc" }], take: limit });
    let published = 0;
    for (const publication of due) {
      let created = false;
      try {
        created = await prisma.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${publication.examCode}))`;
          const current = await tx.resultPublication.findUniqueOrThrow({ where: { id: publication.id }, include: { scoringRun: true } });
          if (current.status !== "SCHEDULED" || current.scheduledAt > new Date()) return false;
          if (await tx.resultPublication.count({ where: { examCode: current.examCode, revision: { gt: current.revision }, status: "PUBLISHED" } })) throw Object.assign(new Error("A newer revision is already published."), { status: 409 });
          await validatePublication(tx, current.scoringRunId);
          const publishedAt = new Date();
          await tx.resultPublication.update({ where: { id: current.id }, data: { status: "PUBLISHED", publishedAt, failureReason: null } });
          await tx.resultEventOutbox.create({ data: { publicationId: current.id, eventType: "ResultPublished", payload: { publicationId: current.id, examCode: current.examCode, scoringRunId: current.scoringRunId, publishedAt: publishedAt.toISOString(), totalCount: current.scoringRun.totalSheets, revision: current.revision, revisionReason: current.revisionReason } } });
          return true;
        }, { timeout: 60000, maxWait: 10000 });
      } catch (error) {
        if ((error as { status?: number }).status !== 409) throw error;
        await prisma.resultPublication.updateMany({ where: { id: publication.id, status: "SCHEDULED" }, data: { status: "FAILED", failureReason: String(error).slice(0, 1000) } });
      }
      if (created) published++;
    }
    return res.json({ considered: due.length, published });
  }));

  router.get("/internal/results/outbox", asyncRoute(async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit);
    const events = await prisma.resultEventOutbox.findMany({ where: { publishedAt: null }, orderBy: { createdAt: "asc" }, take: limit });
    return res.json({ events });
  }));

  router.post("/internal/results/outbox/:eventId/ack", asyncRoute(async (req, res) => {
    const eventId = z.string().uuid().parse(req.params.eventId);
    const update = await prisma.resultEventOutbox.updateMany({ where: { id: eventId, publishedAt: null }, data: { publishedAt: new Date() } });
    if (!update.count && !(await prisma.resultEventOutbox.findUnique({ where: { id: eventId } }))) return res.status(404).json({ error: "Result event not found." });
    return res.json({ published: true });
  }));

  router.get("/internal/results/publications/:publicationId", asyncRoute(async (req, res) => {
    const publication = await prisma.resultPublication.findUnique({ where: { id: z.string().uuid().parse(req.params.publicationId) }, include: { scoringRun: { select: { totalSheets: true } } } });
    if (!publication || publication.status !== "PUBLISHED") return res.status(409).json({ error: "Publication has not been released." });
    return res.json({ publication });
  }));

  router.get("/internal/results/publications/:publicationId/results", asyncRoute(async (req, res) => {
    const publicationId = z.string().uuid().parse(req.params.publicationId);
    const query = z.object({ cursor: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(1000).default(500) }).parse(req.query);
    const publication = await prisma.resultPublication.findUnique({ where: { id: publicationId } });
    if (!publication) return res.status(404).json({ error: "Result publication not found." });
    if (publication.status !== "PUBLISHED") return res.status(409).json({ error: "Results are not published." });
    const entries = await prisma.scoreResult.findMany({
      where: { scoringRunId: publication.scoringRunId, ...(query.cursor ? { applicationId: { gt: query.cursor } } : {}) },
      orderBy: { applicationId: "asc" }, take: query.limit,
      select: { applicationId: true, rawMarks: true, normalizedMarks: true, meritRank: true, correctCount: true, wrongCount: true, blankCount: true, droppedCount: true, priorRawMarks: true, rawChange: true, normalizedChange: true, priorMeritRank: true, markChangeExplanation: true, applicant: { select: { candidateId: true } }, keyVersion: { select: { version: true } } },
    });
    const total = await prisma.scoreResult.count({ where: { scoringRunId: publication.scoringRunId } });
    return res.json({ publicationId, examCode: publication.examCode, scoringRunId: publication.scoringRunId, publishedAt: publication.publishedAt, total, entries: entries.map((entry) => ({ applicationId: entry.applicationId, candidateId: entry.applicant.candidateId, rawMarks: Number(entry.rawMarks), normalizedMarks: Number(entry.normalizedMarks), meritRank: entry.meritRank, correctCount: entry.correctCount, wrongCount: entry.wrongCount, blankCount: entry.blankCount, droppedCount: entry.droppedCount, priorRawMarks: entry.priorRawMarks === null ? null : Number(entry.priorRawMarks), rawChange: entry.rawChange === null ? null : Number(entry.rawChange), normalizedChange: entry.normalizedChange === null ? null : Number(entry.normalizedChange), priorMeritRank: entry.priorMeritRank, markChangeExplanation: entry.markChangeExplanation, answerKeyVersion: entry.keyVersion.version })) });
  }));

  return router;
}
