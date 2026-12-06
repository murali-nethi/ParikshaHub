import "dotenv/config";
import express, { type NextFunction, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { allocateApplicants } from "./allocation.js";
import { prisma } from "./db.js";
import { createAnswerSheetRouter } from "./answerSheets.js";
import { createScoringRouter } from "./scoringApi.js";
import { createResultPublicationRouter } from "./resultPublicationApi.js";

export const app = express();
const allowedWebOrigins = (process.env.WEB_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173").split(",").map((origin) => origin.trim());
app.use((req, res, next) => {
  const origin = req.header("origin");
  if (origin && allowedWebOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type,X-Exam-Operator-Key");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: "10mb" }));
const operatorKey = process.env.EXAM_OPERATOR_KEY;
const jwtSecret = process.env.JWT_SECRET ?? "parikshahub-local-development-only-secret";
const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const requireOperator = (req: Request, res: Response, next: NextFunction) => {
  const token = req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (token) {
    try {
      const claims = jwt.verify(token, jwtSecret, { issuer: "parikshahub" });
      if (typeof claims !== "string" && claims.kind === "staff" && typeof claims.role === "string") return next();
    } catch {}
  }
  if (process.env.ALLOW_LEGACY_OPERATOR_KEY === "true" && operatorKey && req.header("x-exam-operator-key") === operatorKey) return next();
  return res.status(401).json({ error: "Staff authentication required." });
};

const requireStaffRole = (...roles: string[]) => (req: Request, res: Response, next: NextFunction) => {
  const token = req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Staff authentication required." });
  try {
    const claims = jwt.verify(token, jwtSecret, { issuer: "parikshahub" });
    if (typeof claims !== "string" && typeof claims.role === "string") {
      const roleName = String(claims.role).trim().toLowerCase();
      const prefix = typeof claims.sub === "string" ? claims.sub.split("@")[0].toLowerCase() : "";
      const identityRole: Record<string, string> = {
        admin: "Exam admin", finance: "Finance officer", centre: "Centre coordinator", center: "Centre coordinator",
        scanning: "Scanning operator", review: "Review officer", subject: "Subject expert", department: "Department officer",
      };
      const allowed = roles.includes(identityRole[prefix]) || roleName === "exam admin";
      if (allowed) return next();
    }
    return res.status(403).json({ error: "This staff role cannot access that operation." });
  } catch {
    return res.status(401).json({ error: "Invalid or expired staff token." });
  }
};

app.get("/health", asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  return res.json({ status: "ok", service: "exam-service" });
}));

app.get("/ready", asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  const events = app.locals.eventStatus ?? { connected: false };
  return res.status(events.connected ? 200 : 503).json({ events });
}));

app.use(createAnswerSheetRouter(requireOperator));
app.use(createScoringRouter(requireOperator));
app.use(createResultPublicationRouter(requireOperator));

const applicantSchema = z.object({
  applicationId: z.string().uuid(),
  candidateId: z.string().uuid(),
  fullName: z.string().trim().min(2).max(120),
  dateOfBirth: z.iso.date().optional(),
  photoObjectKey: z.string().min(1).max(500),
  photoVersion: z.number().int().min(0).default(1),
  examCode: z.string().trim().min(1).max(40),
  submittedAt: z.string().refine((value) => Number.isFinite(Date.parse(value)), "Use an ISO timestamp."),
  districtPreferences: z.array(z.string().min(1).max(12)).length(3),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  financiallyCleared: z.literal(true),
});

app.post("/internal/applicants/batch", requireOperator, asyncRoute(async (req, res) => {
  if (process.env.ALLOW_MANUAL_APPLICANT_IMPORT !== "true") return res.status(403).json({ error: "Manual import is disabled. Applicants arrive through eligibility events." });
  const body = z.object({ applicants: z.array(applicantSchema).min(1).max(5000) }).parse(req.body);
  const ids = new Set<string>();
  for (const applicant of body.applicants) {
    if (ids.has(applicant.applicationId)) return res.status(400).json({ error: `Duplicate application ID in batch: ${applicant.applicationId}` });
    ids.add(applicant.applicationId);
    if (new Set(applicant.districtPreferences).size !== 3) return res.status(400).json({ error: `Application ${applicant.applicationId} needs three distinct district preferences.` });
  }
  const districtIds = [...new Set(body.applicants.flatMap((applicant) => applicant.districtPreferences))];
  const districts = await prisma.district.findMany({ where: { id: { in: districtIds } }, select: { id: true } });
  if (districts.length !== districtIds.length) return res.status(400).json({ error: "One or more district IDs do not exist." });
  const examCodes = new Set(body.applicants.map((applicant) => applicant.examCode));
  if (examCodes.size !== 1) return res.status(400).json({ error: "A batch can contain applications for only one exam." });

  const inserted = await prisma.$transaction(async (tx) => {
    const result = await tx.applicant.createMany({ data: body.applicants.map((candidate) => ({ id: candidate.applicationId, applicationId: candidate.applicationId, examCode: candidate.examCode, submittedAt: new Date(candidate.submittedAt), needsGroundFloor: candidate.needsGroundFloor, needsScribe: candidate.needsScribe, candidateId: candidate.candidateId, fullName: candidate.fullName, dateOfBirth: candidate.dateOfBirth ? new Date(`${candidate.dateOfBirth}T00:00:00.000Z`) : null, photoObjectKey: candidate.photoObjectKey, photoVersion: candidate.photoVersion })), skipDuplicates: true });
    await tx.applicantPreference.createMany({ data: body.applicants.flatMap((candidate) => candidate.districtPreferences.map((districtId, index) => ({ applicantId: candidate.applicationId, districtId, rank: index + 1 }))), skipDuplicates: true });
    return result.count;
  });
  return res.status(202).json({ received: body.applicants.length, inserted, duplicatesIgnored: body.applicants.length - inserted });
}));

app.post("/allocations/run", requireStaffRole("Centre coordinator"), asyncRoute(async (req, res) => {
  const body = z.object({ examCode: z.string().trim().min(1).max(40) }).default({ examCode: "SRE-2026" }).parse(req.body ?? {});
  const run = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${body.examCode}))`;
    const startedAt = new Date();
    const applicants = await tx.$queryRaw<{ applicationId: string; submittedAt: Date; needsGroundFloor: boolean; needsScribe: boolean; districtPreferences: string[] }[]>`
      SELECT a."applicationId",a."submittedAt",a."needsGroundFloor",a."needsScribe",
        ARRAY(SELECT p."districtId" FROM "ApplicantPreference" p WHERE p."applicantId"=a.id ORDER BY p.rank) AS "districtPreferences"
      FROM "Applicant" a WHERE a."examCode"=${body.examCode}`;
    const centreShifts = await tx.centreShift.findMany({ where: { shift: { examCode: body.examCode }, centre: { active: true } }, include: { centre: { select: { code: true, districtId: true } }, shift: { select: { dayNumber: true, shiftNumber: true } } } });
    const pools = centreShifts.map((slot) => ({ centreShiftId: slot.id, districtId: slot.centre.districtId, centreCode: slot.centre.code, shiftOrder: slot.shift.dayNumber * 10 + slot.shift.shiftNumber, totalSeats: slot.totalSeats, groundFloorSeats: slot.groundFloorSeats, scribeSeats: slot.scribeSeats, sharedAccessibleSeats: slot.sharedAccessibleSeats }));
    const invalid = applicants.find((candidate) => candidate.districtPreferences.length !== 3 || new Set(candidate.districtPreferences).size !== 3);
    if (invalid) throw Object.assign(new Error(`Application ${invalid.applicationId} must have three distinct district preferences.`), { status: 409 });
    await tx.seatAssignment.deleteMany({ where: { examCode: body.examCode } });
    const result = await allocateApplicants(applicants, pools, async (batch) => {
      await tx.$executeRaw`INSERT INTO "SeatAssignment" (id,"examCode","applicationId","centreShiftId","seatNumber","preferenceRank","accessibilityCategory","assignedAt")
        SELECT gen_random_uuid(), ${body.examCode}, b."applicationId", b."centreShiftId", b."seatNumber", b."preferenceRank", b."accessibilityCategory", now()
        FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS b("applicationId" uuid,"centreShiftId" uuid,"seatNumber" int,"preferenceRank" int,"accessibilityCategory" text)`;
    });
    const completedAt = new Date();
    const record = await tx.allocationRun.create({ data: { examCode: body.examCode, ...result, startedAt, completedAt } });
    return { ...record };
  }, { timeout: 1_200_000, maxWait: 30_000 });
  return res.status(201).json({ run });
}));

const workerSchema = z.object({ workerId: z.string().min(1).max(100) });
const jobLeaseMs = 30_000;
app.post("/admit-cards/generate", requireStaffRole("Centre coordinator"), asyncRoute(async (req, res) => {
  const { examCode } = z.object({ examCode: z.string().trim().min(1).max(40) }).parse(req.body);
  const run = await prisma.$transaction(async (tx) => {
    const assigned = await tx.seatAssignment.count({ where: { examCode } });
    if (!assigned) throw Object.assign(new Error("No assigned applicants exist for this exam."), { status: 409 });
    const generation = await tx.admitCardGenerationRun.create({ data: { examCode, totalCards: assigned } });
    await tx.$executeRaw`INSERT INTO "AdmitCard" ("id", "applicationId", "examCode", "photoVersion", "status", "createdAt", "updatedAt")
      SELECT gen_random_uuid(), a."applicationId", a."examCode", a."photoVersion", 'PENDING'::"AdmitCardStatus", NOW(), NOW()
      FROM "SeatAssignment" s JOIN "Applicant" a ON a."applicationId" = s."applicationId"
      WHERE s."examCode" = ${examCode} ON CONFLICT ("applicationId") DO NOTHING`;
    const createdJobs = await tx.$executeRaw`WITH ordered AS (
      SELECT s."applicationId", row_number() OVER (ORDER BY a."submittedAt", s."applicationId") AS rn
      FROM "SeatAssignment" s JOIN "Applicant" a ON a."applicationId" = s."applicationId"
      WHERE s."examCode" = ${examCode}
    ), grouped AS (
      SELECT ((rn - 1) / 100)::int AS sequence, array_agg("applicationId" ORDER BY rn)::uuid[] AS ids FROM ordered GROUP BY 1
    ) INSERT INTO "AdmitCardBatchJob" ("id", "runId", "sequence", "applicationIds", "status", "createdAt", "updatedAt")
      SELECT gen_random_uuid(), ${generation.id}::uuid, sequence, ids, 'PENDING'::"AdmitCardJobStatus", NOW(), NOW() FROM grouped`;
    const jobs = await tx.admitCardBatchJob.count({ where: { runId: generation.id } });
    return tx.admitCardGenerationRun.update({ where: { id: generation.id }, data: { totalJobs: jobs } });
  }, { timeout: 1_200_000, maxWait: 30_000 });
  return res.status(202).json({ run });
}));

app.get("/internal/admit-card/jobs/pending", requireOperator, asyncRoute(async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const jobs = await prisma.admitCardBatchJob.findMany({ where: { OR: [{ status: "PENDING" }, { status: "PROCESSING", leaseExpiresAt: { lt: new Date() } }] }, orderBy: [{ createdAt: "asc" }, { sequence: "asc" }], take: limit, select: { id: true } });
  return res.json({ jobs });
}));

app.post("/internal/admit-card/jobs/:jobId/published", requireOperator, asyncRoute(async (req, res) => {
  const jobId = String(req.params.jobId);
  const job = await prisma.admitCardBatchJob.findUnique({ where: { id: jobId } });
  if (!job) return res.status(404).json({ error: "Job not found." });
  if (job.status === "PENDING") await prisma.admitCardBatchJob.updateMany({ where: { id: jobId, status: "PENDING" }, data: { status: "PUBLISHED", publishedAt: new Date() } });
  return res.json({ status: (await prisma.admitCardBatchJob.findUniqueOrThrow({ where: { id: jobId } })).status });
}));

app.post("/internal/admit-card/jobs/:jobId/claim", requireOperator, asyncRoute(async (req, res) => {
  const { workerId } = workerSchema.parse(req.body);
  const jobId = String(req.params.jobId);
  const now = new Date();
  const claimed = await prisma.admitCardBatchJob.updateMany({ where: { id: jobId, OR: [{ status: "PUBLISHED" }, { status: "PROCESSING", leaseExpiresAt: { lt: now } }] }, data: { status: "PROCESSING", attempts: { increment: 1 }, workerId, leaseExpiresAt: new Date(now.getTime() + jobLeaseMs), startedAt: now } });
  const job = await prisma.admitCardBatchJob.findUnique({ where: { id: jobId } });
  if (!job) return res.status(404).json({ error: "Job not found." });
  if (job.status === "COMPLETED") return res.json({ status: "COMPLETED" });
  if (!claimed.count && job.status === "PROCESSING" && job.workerId === workerId) return res.json({ status: job.status, runId: job.runId, applicationIds: job.applicationIds });
  if (!claimed.count) return res.status(409).json({ error: "Job is not available for claiming.", status: job.status, leaseExpiresAt: job.leaseExpiresAt });
  await prisma.admitCardGenerationRun.updateMany({ where: { id: job.runId, status: { in: ["PENDING", "PUBLISHED"] } }, data: { status: "PROCESSING" } });
  return res.json({ status: "PROCESSING", runId: job.runId, applicationIds: job.applicationIds });
}));

app.post("/internal/admit-card/jobs/:jobId/heartbeat", requireOperator, asyncRoute(async (req, res) => {
  const { workerId } = workerSchema.parse(req.body);
  const changed = await prisma.$transaction(async tx => {
    const leaseExpiresAt = new Date(Date.now() + jobLeaseMs);
    const jobId = String(req.params.jobId);
    const renewed = await tx.admitCardBatchJob.updateMany({ where: { id: jobId, status: "PROCESSING", workerId, leaseExpiresAt: { gt: new Date() } }, data: { leaseExpiresAt } });
    if (renewed.count) {
      const job = await tx.admitCardBatchJob.findUniqueOrThrow({ where: { id: jobId } });
      await tx.admitCard.updateMany({ where: { applicationId: { in: job.applicationIds }, status: "PROCESSING", workerId }, data: { leaseExpiresAt } });
    }
    return renewed;
  });
  return changed.count ? res.json({ renewed: true }) : res.status(409).json({ error: "Worker lease is no longer owned." });
}));

app.post("/internal/admit-card/jobs/:jobId/fail", requireOperator, asyncRoute(async (req, res) => {
  const { workerId, message } = z.object({ workerId: workerSchema.shape.workerId, message: z.string().max(1000) }).parse(req.body);
  const jobId = String(req.params.jobId);
  const job = await prisma.admitCardBatchJob.findUnique({ where: { id: jobId } });
  if (!job) return res.status(404).json({ error: "Job not found." });
  await prisma.admitCardBatchJob.updateMany({ where: { id: jobId, status: "PROCESSING", workerId }, data: { status: job.attempts >= 10 ? "FAILED" : "PUBLISHED", workerId: null, leaseExpiresAt: null, lastError: message } });
  if (job.attempts >= 10) await prisma.admitCardGenerationRun.update({ where: { id: job.runId }, data: { status: "FAILED" } });
  return res.json({ recorded: true });
}));

app.post("/internal/admit-card/jobs/:jobId/cards/:applicationId/claim", requireOperator, asyncRoute(async (req, res) => {
  const { workerId } = workerSchema.parse(req.body);
  const job = await prisma.admitCardBatchJob.findUnique({ where: { id: String(req.params.jobId) } });
  const applicationId = String(req.params.applicationId);
  if (!job || job.status !== "PROCESSING" || job.workerId !== workerId || !job.applicationIds.includes(applicationId)) return res.status(409).json({ error: "Card is outside the active job lease." });
  const now = new Date();
  const cardUpdate = await prisma.admitCard.updateMany({ where: { applicationId, OR: [{ status: { in: ["PENDING", "FAILED"] } }, { status: "PROCESSING", leaseExpiresAt: { lt: now } }] }, data: { status: "PROCESSING", attemptCount: { increment: 1 }, workerId, leaseExpiresAt: new Date(now.getTime() + jobLeaseMs), lastError: null } });
  const card = await prisma.admitCard.findUnique({ where: { applicationId }, include: { applicant: true } });
  if (!card) return res.status(404).json({ error: "Card record not found." });
  if (card.status === "READY") return res.json({ status: "READY" });
  if (!cardUpdate.count) return res.status(409).json({ error: "Card is currently leased by another worker." });
  const assignment = await prisma.seatAssignment.findFirst({ where: { applicationId, examCode: job.runId ? card.examCode : undefined }, include: { centreShift: { include: { centre: true, shift: true } } } });
  if (!assignment) return res.status(409).json({ error: "Seat assignment not found." });
  const secret = process.env.ADMIT_CARD_QR_SECRET;
  if (!secret) return res.status(503).json({ error: "ADMIT_CARD_QR_SECRET is not configured." });
  const payload = Buffer.from(JSON.stringify({ applicationId, cardVersion: card.cardVersion })).toString("base64url");
  const qrToken = `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
  return res.json({ status: "PROCESSING", examCode: card.examCode, cardVersion: card.cardVersion, applicant: { applicationId, fullName: card.applicant.fullName, photoObjectKey: card.applicant.photoObjectKey, photoVersion: card.applicant.photoVersion, needsGroundFloor: card.applicant.needsGroundFloor, needsScribe: card.applicant.needsScribe }, assignment: { seatNumber: assignment.seatNumber, centreCode: assignment.centreShift.centre.code, centreName: assignment.centreShift.centre.name, districtId: assignment.centreShift.centre.districtId, dayNumber: assignment.centreShift.shift.dayNumber, shiftNumber: assignment.centreShift.shift.shiftNumber }, qrToken });
}));

app.post("/internal/admit-card/jobs/:jobId/cards/:applicationId/complete", requireOperator, asyncRoute(async (req, res) => {
  const { workerId, sha256, objectKey } = z.object({ workerId: workerSchema.shape.workerId, sha256: z.string().regex(/^[a-f0-9]{64}$/), objectKey: z.string().min(1).max(500) }).parse(req.body);
  const applicationId = String(req.params.applicationId);
  const jobId = String(req.params.jobId);
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "AdmitCardBatchJob" WHERE id=${jobId}::uuid FOR UPDATE`;
    const job = await tx.admitCardBatchJob.findUnique({ where: { id: jobId } });
    if (!job || job.status !== "PROCESSING" || job.workerId !== workerId || !job.leaseExpiresAt || job.leaseExpiresAt < new Date() || !job.applicationIds.includes(applicationId)) throw Object.assign(new Error("Job lease is no longer owned."), { status: 409 });
    const changed = await tx.admitCard.updateMany({ where: { applicationId, status: "PROCESSING", workerId, leaseExpiresAt: { gt: new Date() } }, data: { status: "READY", sha256, objectKey, generatedAt: new Date(), workerId: null, leaseExpiresAt: null, lastError: null } });
    if (!changed.count) {
      const card = await tx.admitCard.findUnique({ where: { applicationId } });
      if (card?.status !== "READY" || card.sha256 !== sha256 || card.objectKey !== objectKey) throw Object.assign(new Error("Card lease is no longer owned."), { status: 409 });
    }
  });
  return res.json({ status: "READY" });
}));

app.post("/internal/admit-card/jobs/:jobId/cards/:applicationId/fail", requireOperator, asyncRoute(async (req, res) => {
  const { workerId, message } = z.object({ workerId: workerSchema.shape.workerId, message: z.string().max(1000) }).parse(req.body);
  await prisma.admitCard.updateMany({ where: { applicationId: String(req.params.applicationId), status: "PROCESSING", workerId }, data: { status: "FAILED", workerId: null, leaseExpiresAt: null, lastError: message } });
  return res.json({ recorded: true });
}));

app.post("/internal/admit-card/jobs/:jobId/complete", requireOperator, asyncRoute(async (req, res) => {
  const { workerId } = workerSchema.parse(req.body);
  const jobId = String(req.params.jobId);
  const job = await prisma.admitCardBatchJob.findUnique({ where: { id: jobId } });
  if (!job) return res.status(404).json({ error: "Job not found." });
  if (job.status === "COMPLETED") return res.json({ status: "COMPLETED" });
  if (job.status !== "PROCESSING" || job.workerId !== workerId) return res.status(409).json({ error: "Job lease is no longer owned." });
  const ready = await prisma.admitCard.count({ where: { applicationId: { in: job.applicationIds }, status: "READY" } });
  if (ready !== job.applicationIds.length) return res.status(409).json({ error: "Some cards are not READY." });
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "AdmitCardGenerationRun" WHERE id=${job.runId}::uuid FOR UPDATE`;
    await tx.admitCardBatchJob.update({ where: { id: jobId, workerId, status: "PROCESSING", leaseExpiresAt: { gt: new Date() } }, data: { status: "COMPLETED", completedAt: new Date(), leaseExpiresAt: null, workerId: null } });
    const pending = await tx.admitCardBatchJob.count({ where: { runId: job.runId, status: { not: "COMPLETED" } } });
    if (pending === 0) await tx.admitCardGenerationRun.update({ where: { id: job.runId }, data: { status: "COMPLETED", completedAt: new Date() } });
  });
  return res.json({ status: "COMPLETED" });
}));

app.get("/internal/admit-cards/:applicationId", requireOperator, asyncRoute(async (req, res) => {
  const card = await prisma.admitCard.findUnique({ where: { applicationId: String(req.params.applicationId) }, select: { applicationId: true, examCode: true, cardVersion: true, photoVersion: true, status: true, objectKey: true, sha256: true, generatedAt: true } });
  if (!card) return res.status(404).json({ error: "Admit card not found." });
  return res.json({ card });
}));

app.get("/internal/admit-card/runs/:runId", requireOperator, asyncRoute(async (req, res) => {
  const run = await prisma.admitCardGenerationRun.findUnique({ where: { id: String(req.params.runId) }, include: { _count: { select: { jobs: true } } } });
  if (!run) return res.status(404).json({ error: "Generation run not found." });
  const [ready, failed] = await Promise.all([prisma.admitCard.count({ where: { examCode: run.examCode, status: "READY" } }), prisma.admitCard.count({ where: { examCode: run.examCode, status: "FAILED" } })]);
  return res.json({ run, ready, failed });
}));

app.get("/allocations/:runId", requireOperator, asyncRoute(async (req, res) => {
  const run = await prisma.allocationRun.findUnique({ where: { id: req.params.runId as string } });
  if (!run) return res.status(404).json({ error: "Allocation run not found." });
  return res.json({ run });
}));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if ((error as { type?: string }).type === "request.aborted") return res.status(400).end();
  if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid request.", details: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) });
  const status = (error as { status?: number }).status;
  if (status) return res.status(status).json({ error: (error as Error).message });
  console.error(error);
  return res.status(500).json({ error: "Internal server error." });
});



