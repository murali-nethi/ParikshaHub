import "dotenv/config";
import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "./db.js";
import { ensureBucket, minioBucket, s3 } from "./objectStore.js";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const app = express();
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
app.use(express.json({ limit: "64kb" }));
const jwtSecret = process.env.JWT_SECRET ?? "parikshahub-local-development-only-secret";
const gatewaySecret = process.env.GATEWAY_WEBHOOK_SECRET ?? "parikshahub-local-gateway-secret";
const examId = "SRE-2026";
const feePaise = 50_000;
const operatorKey = process.env.EXAM_OPERATOR_KEY;
const notificationRetryBaseMs = Number(process.env.NOTIFICATIONS_RETRY_BASE_MS ?? 5000);
type AuthRequest = Request & { candidateId?: string };
type StaffClaims = { sub: string; role: string; kind: "staff" };

const staffAccounts: Record<string, { password: string; role: string; name: string }> = {
  "admin@parikshahub.local": { password: process.env.STAFF_ADMIN_PASSWORD ?? "Admin@2026", role: "Exam admin", name: "Exam Administrator" },
  "finance@parikshahub.local": { password: process.env.STAFF_FINANCE_PASSWORD ?? "Finance@2026", role: "Finance officer", name: "Finance Officer" },
  "centre@parikshahub.local": { password: process.env.STAFF_CENTRE_PASSWORD ?? "Centre@2026", role: "Centre coordinator", name: "Centre Coordinator" },
  "scanning@parikshahub.local": { password: process.env.STAFF_SCANNING_PASSWORD ?? "Scanning@2026", role: "Scanning operator", name: "Scanning Operator" },
  "review@parikshahub.local": { password: process.env.STAFF_REVIEW_PASSWORD ?? "Review@2026", role: "Review officer", name: "Review Officer" },
  "subject@parikshahub.local": { password: process.env.STAFF_SUBJECT_PASSWORD ?? "Subject@2026", role: "Subject expert", name: "Subject Expert" },
  "department@parikshahub.local": { password: process.env.STAFF_DEPARTMENT_PASSWORD ?? "Department@2026", role: "Department officer", name: "Department Officer" },
};

function issueToken(candidateId: string) {
  return jwt.sign({ sub: candidateId }, jwtSecret, { expiresIn: "12h", issuer: "parikshahub" });
}

function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const token = req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Authentication required." });
  try {
    const claims = jwt.verify(token, jwtSecret, { issuer: "parikshahub" });
    if (typeof claims === "string" || typeof claims.sub !== "string") throw new Error("Invalid token");
    req.candidateId = claims.sub;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token." });
  }
}

function requireOperator(req: Request, res: Response, next: NextFunction) {
  const token = req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (token) {
    try {
      const claims = jwt.verify(token, jwtSecret, { issuer: "parikshahub" });
      if (typeof claims !== "string" && claims.kind === "staff" && typeof claims.role === "string") return next();
    } catch {}
  }
  if (process.env.ALLOW_LEGACY_OPERATOR_KEY === "true" && operatorKey && req.header("x-exam-operator-key") === operatorKey) return next();
  return res.status(401).json({ error: "Staff authentication required." });
}

function requireStaffRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return res.status(401).json({ error: "Staff authentication required." });
    try {
      const claims = jwt.verify(token, jwtSecret, { issuer: "parikshahub" });
      if (typeof claims !== "string" && typeof claims.role === "string" && (roles.includes(claims.role) || claims.role === "Exam admin")) return next();
      return res.status(403).json({ error: "This staff role cannot access that operation." });
    } catch {
      return res.status(401).json({ error: "Invalid or expired staff token." });
    }
  };
}

const asyncRoute = (fn: (req: AuthRequest, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    Promise.resolve(fn(req as AuthRequest, res)).catch(next);

app.get("/health", (_req, res) => res.json({ status: "ok", service: "candidate-service" }));

app.post("/auth/register", asyncRoute(async (req, res) => {
  const body = z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(254), password: z.string().min(10).max(128), dateOfBirth: z.iso.date(), phone: z.string().regex(/^\+?[1-9]\d{7,14}$/).optional() }).parse(req.body);
  const email = body.email.toLowerCase();
  const passwordHash = await bcrypt.hash(body.password, 12);
  try {
    const candidate = await prisma.candidate.create({ data: { name: body.name, email, passwordHash, dateOfBirth: new Date(`${body.dateOfBirth}T00:00:00.000Z`), phone: body.phone }, select: { id: true, name: true, email: true, createdAt: true } });
    return res.status(201).json({ candidate, token: issueToken(candidate.id) });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return res.status(409).json({ error: "An account with this email already exists." });
    throw error;
  }
}));

app.post("/auth/login", asyncRoute(async (req, res) => {
  const body = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) }).parse(req.body);
  const candidate = await prisma.candidate.findUnique({ where: { email: body.email.toLowerCase() } });
  if (!candidate || !(await bcrypt.compare(body.password, candidate.passwordHash))) return res.status(401).json({ error: "Email or password is incorrect." });
  return res.json({ candidate: { id: candidate.id, name: candidate.name, email: candidate.email }, token: issueToken(candidate.id) });
}));

app.post("/staff/auth/login", asyncRoute(async (req, res) => {
  const body = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) }).parse(req.body);
  const account = staffAccounts[body.email.toLowerCase()];
  if (!account) return res.status(401).json({ error: "Staff email or password is incorrect." });
  const supplied = Buffer.from(body.password);
  const expected = Buffer.from(account.password);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(401).json({ error: "Staff email or password is incorrect." });
  const token = jwt.sign({ sub: body.email.toLowerCase(), role: account.role, kind: "staff" }, jwtSecret, { expiresIn: "8h", issuer: "parikshahub" });
  return res.json({ token, role: account.role, name: account.name, email: body.email.toLowerCase() });
}));

app.put("/profile/photo", requireAuth, express.raw({ type: ["image/jpeg", "image/png"], limit: "5mb" }), asyncRoute(async (req, res) => {
  if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: "Upload a JPEG or PNG image." });
  const mime = req.header("content-type")?.split(";")[0];
  const jpeg = mime === "image/jpeg" && req.body[0] === 0xff && req.body[1] === 0xd8 && req.body[2] === 0xff;
  const png = mime === "image/png" && req.body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!jpeg && !png) return res.status(400).json({ error: "The image content does not match JPEG or PNG." });
  await ensureBucket();
  const key = `candidate-photos/${req.candidateId}/${randomUUID()}.${jpeg ? "jpg" : "png"}`;
  await s3.send(new PutObjectCommand({ Bucket: minioBucket, Key: key, Body: req.body, ContentType: mime }));
  const candidate = await prisma.candidate.update({ where: { id: req.candidateId! }, data: { photoObjectKey: key, photoVersion: { increment: 1 } }, select: { id: true, photoObjectKey: true, photoVersion: true } });
  return res.json({ photoVersion: candidate.photoVersion, status: "saved" });
}));

app.get("/auth/me", requireAuth, asyncRoute(async (req, res) => {
  const candidate = await prisma.candidate.findUnique({ where: { id: req.candidateId! }, select: { id: true, name: true, email: true, createdAt: true } });
  if (!candidate) return res.status(404).json({ error: "Candidate not found." });
  return res.json({ candidate });
}));

app.put("/profile/contact", requireAuth, asyncRoute(async (req, res) => {
  const body = z.object({ phone: z.string().regex(/^\+?[1-9]\d{7,14}$/).nullable() }).parse(req.body);
  const candidate = await prisma.candidate.update({ where: { id: req.candidateId! }, data: { phone: body.phone }, select: { id: true, phone: true } });
  return res.json({ candidate });
}));

app.get("/districts", requireAuth, asyncRoute(async (_req, res) => {
  return res.json({ districts: await prisma.district.findMany({ orderBy: { id: "asc" }, select: { id: true, name: true } }) });
}));

app.post("/applications", requireAuth, asyncRoute(async (req, res) => {
  const body = z.object({ districtIds: z.array(z.string().min(1).max(12)).length(3), needsGroundFloor: z.boolean().default(false), needsScribe: z.boolean().default(false) }).parse(req.body);
  if (new Set(body.districtIds).size !== 3) return res.status(400).json({ error: "Choose three different districts." });
  const districts = await prisma.district.findMany({ where: { id: { in: body.districtIds } }, select: { id: true } });
  if (districts.length !== 3) return res.status(400).json({ error: "One or more district IDs are invalid." });
  try {
    const application = await prisma.$transaction(async (tx) => {
      const created = await tx.application.create({ data: {
        candidateId: req.candidateId!, examId, needsGroundFloor: body.needsGroundFloor, needsScribe: body.needsScribe,
        preferences: { create: body.districtIds.map((districtId, index) => ({ districtId, rank: index + 1 })) },
        payment: { create: { amountPaise: feePaise, idempotencyKey: `exam-fee:${req.candidateId}:${examId}` } },
      }, include: { preferences: { include: { district: true }, orderBy: { rank: "asc" } }, payment: true } });
      const candidate = await tx.candidate.findUniqueOrThrow({ where: { id: req.candidateId! } });
      await tx.outboxEvent.create({ data: { aggregateType: "Application", aggregateId: created.id, eventType: "ApplicationSubmitted", payload: {
        applicationId: created.id, candidateId: candidate.id, examId,
        fullName: candidate.name, dateOfBirth: candidate.dateOfBirth?.toISOString().slice(0, 10) ?? null,
        submittedAt: created.createdAt.toISOString(), districtPreferences: body.districtIds,
        needsGroundFloor: created.needsGroundFloor, needsScribe: created.needsScribe,
        photoObjectKey: candidate.photoObjectKey, photoVersion: candidate.photoVersion,
      } } });
      return created;
    });
    return res.status(201).json({ application });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return res.status(409).json({ error: "An application already exists for this exam." });
    throw error;
  }
}));

app.get("/applications/me", requireAuth, asyncRoute(async (req, res) => {
  const applications = await prisma.application.findMany({ where: { candidateId: req.candidateId! }, orderBy: { createdAt: "desc" }, include: { preferences: { include: { district: true }, orderBy: { rank: "asc" } }, payment: true } });
  return res.json({ applications });
}));

async function applyGatewayEvent(input: { paymentId: string; providerEventId: string; occurredAt?: Date }) {
  return prisma.$transaction(async (tx) => {
    // Serialize callback/status-query transitions before reading status or recording a receipt.
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id=${input.paymentId}::uuid FOR UPDATE`;
    const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, include: { application: true, gatewayCharge: true } });
    if (!payment || !payment.gatewayCharge) throw Object.assign(new Error("Payment or gateway charge not found."), { status: 404 });
    if (payment.gatewayCharge.status !== "SUCCEEDED" || payment.gatewayCharge.amountPaise !== payment.amountPaise) throw Object.assign(new Error("Gateway charge does not match the payment."), { status: 409 });
    const receipt = await tx.paymentCallbackReceipt.findUnique({ where: { providerEventId: input.providerEventId } });
    if (receipt && receipt.paymentId !== payment.id) throw Object.assign(new Error("Provider event belongs to another payment."), { status: 409 });
    const inserted = await tx.paymentCallbackReceipt.createMany({ data: [{ paymentId: payment.id, providerEventId: input.providerEventId, providerOccurredAt: input.occurredAt, payload: { type: "PAYMENT_SUCCEEDED", providerRef: payment.gatewayCharge.providerRef } }], skipDuplicates: true });
    if (inserted.count === 0) return { duplicate: true, status: payment.status };
    const updated = await tx.payment.updateMany({ where: { id: payment.id, status: { not: "PAID" } }, data: { status: "PAID", paidAt: new Date() } });
    if (updated.count === 1) {
      await tx.application.update({ where: { id: payment.applicationId }, data: { status: "PAYMENT_CONFIRMED" } });
      await tx.outboxEvent.create({ data: { aggregateType: "Payment", aggregateId: payment.id, eventType: "PaymentConfirmed", payload: { paymentId: payment.id, applicationId: payment.applicationId, amountPaise: payment.amountPaise } } });
    }
    return { duplicate: false, status: "PAID" };
  });
}

app.get("/payments/:paymentId", requireAuth, asyncRoute(async (req, res) => {
  const payment = await prisma.payment.findFirst({ where: { id: String(req.params.paymentId), application: { candidateId: req.candidateId! } }, include: { gatewayCharge: true } });
  if (!payment) return res.status(404).json({ error: "Payment not found." });
  return res.json({ payment });
}));

app.post("/simulator/payments/:paymentId/checkout", requireAuth, asyncRoute(async (req, res) => {
  const body = z.object({ timeout: z.boolean().default(false) }).parse(req.body ?? {});
  const payment = await prisma.payment.findFirst({ where: { id: String(req.params.paymentId), application: { candidateId: req.candidateId! } } });
  if (!payment) return res.status(404).json({ error: "Payment not found." });
  if (payment.waiverStatus === "APPROVED") return res.status(409).json({ error: "This application has an approved fee waiver." });
  const charge = await prisma.gatewayCharge.upsert({ where: { paymentId: payment.id }, update: {}, create: { paymentId: payment.id, providerRef: `sim_${randomUUID()}`, idempotencyKey: payment.idempotencyKey, amountPaise: payment.amountPaise } });
  return res.status(body.timeout ? 504 : 200).json({ result: body.timeout ? "TIMEOUT" : "CHARGED_CALLBACK_PENDING", paymentId: payment.id, providerRef: charge.providerRef, amountPaise: charge.amountPaise, message: "The simulator records one successful charge; callback delivery is separate." });
}));

app.post("/simulator/payments/:paymentId/callback", requireAuth, asyncRoute(async (req, res) => {
  const body = z.object({ providerEventId: z.string().min(1).max(120), delaySeconds: z.number().int().min(0).max(86_400).default(0) }).parse(req.body ?? {});
  const payment = await prisma.payment.findFirst({ where: { id: String(req.params.paymentId), application: { candidateId: req.candidateId! } } });
  if (!payment) return res.status(404).json({ error: "Payment not found." });
  const result = await applyGatewayEvent({ paymentId: payment.id, providerEventId: body.providerEventId, occurredAt: new Date(Date.now() - body.delaySeconds * 1000) });
  return res.json(result);
}));

app.post("/simulator/payments/:paymentId/status-query", requireAuth, asyncRoute(async (req, res) => {
  const body = z.object({ gatewayStatus: z.enum(["PENDING", "FAILED", "PAID"]) }).parse(req.body);
  const payment = await prisma.payment.findFirst({ where: { id: String(req.params.paymentId), application: { candidateId: req.candidateId! }, gatewayCharge: { isNot: null } } });
  if (!payment) return res.status(404).json({ error: "Payment or gateway charge not found." });
  if (body.gatewayStatus === "PAID") {
    const result = await applyGatewayEvent({ paymentId: payment.id, providerEventId: `status-query:${randomUUID()}` });
    return res.json({ gatewayStatus: body.gatewayStatus, ...result });
  }
  const updated = await prisma.payment.updateMany({ where: { id: payment.id, status: { not: "PAID" } }, data: { status: body.gatewayStatus } });
  return res.json({ gatewayStatus: body.gatewayStatus, status: updated.count ? body.gatewayStatus : "PAID", ignoredAsAlreadyPaid: updated.count === 0 });
}));

app.post("/payments/callback", asyncRoute(async (req, res) => {
  const signature = req.header("x-gateway-signature") ?? "";
  const expected = createHmac("sha256", gatewaySecret).update(JSON.stringify(req.body)).digest("hex");
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(signature);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) return res.status(401).json({ error: "Invalid gateway signature." });
  const body = z.object({ paymentId: z.string().uuid(), providerEventId: z.string().min(1).max(120), occurredAt: z.string().datetime().optional() }).parse(req.body);
  const result = await applyGatewayEvent({ paymentId: body.paymentId, providerEventId: body.providerEventId, occurredAt: body.occurredAt ? new Date(body.occurredAt) : undefined });
  return res.json(result);
}));

app.get("/admit-cards/verify/:token", asyncRoute(async (req, res) => {
  const secret = process.env.ADMIT_CARD_QR_SECRET ?? jwtSecret;
  const [payload, signature, extra] = String(req.params.token).split(".");
  if (!payload || !signature || extra) return res.status(400).json({ valid: false });
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  if (Buffer.byteLength(signature) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return res.status(400).json({ valid: false });
  let claims: { applicationId: string; cardVersion: number };
  try { claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return res.status(400).json({ valid: false }); }
  const statusResponse = await fetch(`${process.env.EXAM_SERVICE_URL ?? "http://localhost:4102"}/internal/admit-cards/${claims.applicationId}`, { headers: { "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY ?? "" } });
  if (!statusResponse.ok) return res.json({ valid: false });
  const data = await statusResponse.json() as { card?: { status: string; cardVersion: number; examCode: string } };
  return res.json({ valid: data.card?.status === "READY" && data.card.cardVersion === claims.cardVersion, examCode: data.card?.examCode });
}));

app.get("/admit-cards/me", requireAuth, asyncRoute(async (req, res) => {
  const applications = await prisma.application.findMany({ where: { candidateId: req.candidateId! }, select: { id: true, examId: true, status: true } });
  const cards = await Promise.all(applications.map(async (application) => {
    const response = await fetch(`${process.env.EXAM_SERVICE_URL ?? "http://localhost:4102"}/internal/admit-cards/${application.id}`, { headers: { "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY ?? "" } });
    if (!response.ok) return { applicationId: application.id, status: "NOT_GENERATED" };
    const result = await response.json() as { card: { status: string; cardVersion: number; objectKey?: string | null; sha256?: string | null } };
    const card = result.card;
    const downloadUrl = card.status === "READY" && card.objectKey ? await getSignedUrl(s3, new GetObjectCommand({ Bucket: minioBucket, Key: card.objectKey, ResponseContentDisposition: `attachment; filename="admit-card-${application.id}.pdf"` }), { expiresIn: 60 }) : undefined;
    return { applicationId: application.id, examId: application.examId, status: card.status, cardVersion: card.cardVersion, sha256: card.sha256, downloadUrl };
  }));
  return res.json({ admitCards: cards });
}));

app.get("/admit-cards/:applicationId", requireAuth, asyncRoute(async (req, res) => {
  const applicationId = String(req.params.applicationId);
  const owned = await prisma.application.findFirst({ where: { id: applicationId, candidateId: req.candidateId! }, select: { id: true } });
  if (!owned) return res.status(404).json({ error: "Admit card not found." });
  const response = await fetch(`${process.env.EXAM_SERVICE_URL ?? "http://localhost:4102"}/internal/admit-cards/${applicationId}`, { headers: { "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY ?? "" } });
  if (!response.ok) return res.json({ applicationId, status: "NOT_GENERATED" });
  const result = await response.json() as { card: { status: string; cardVersion: number; objectKey?: string | null; sha256?: string | null } };
  const card = result.card;
  const downloadUrl = card.status === "READY" && card.objectKey ? await getSignedUrl(s3, new GetObjectCommand({ Bucket: minioBucket, Key: card.objectKey, ResponseContentDisposition: `attachment; filename="admit-card-${applicationId}.pdf"` }), { expiresIn: 60 }) : undefined;
  return res.json({ applicationId, status: card.status, cardVersion: card.cardVersion, sha256: card.sha256, downloadUrl });
}));

app.get("/results/me", requireAuth, asyncRoute(async (req, res) => {
  const releases = await prisma.resultRelease.findMany({ select: { publicationId: true } });
  const results = await prisma.publishedResult.findMany({ where: { candidateId: req.candidateId!, publicationId: { in: releases.map(r => r.publicationId) } }, orderBy: [{ examId: "asc" }, { meritRank: "asc" }] });
  return res.json({ results });
}));

app.get("/results/:applicationId", requireAuth, asyncRoute(async (req, res) => {
  const releases = await prisma.resultRelease.findMany({ select: { publicationId: true } });
  const result = await prisma.publishedResult.findFirst({ where: { applicationId: String(req.params.applicationId), candidateId: req.candidateId!, publicationId: { in: releases.map(r => r.publicationId) } } });
  if (!result) return res.status(404).json({ error: "Published result not found." });
  return res.json({ result });
}));

app.get("/results/:applicationId/history", requireAuth, asyncRoute(async (req, res) => {
  const owned = await prisma.application.findFirst({ where: { id: String(req.params.applicationId), candidateId: req.candidateId! } });
  if (!owned) return res.sendStatus(404);
  const active = await prisma.resultRelease.findUnique({ where: { examId: owned.examId } });
  if (!active) return res.json({ revisions: [] });
  const complete = await prisma.resultProjection.findMany({ where: { examId: owned.examId, status: "COMPLETED", publishedAt: { lte: new Date() }, revision: { lte: active.revision } }, select: { publicationId: true } });
  const revisions = await prisma.publishedResult.findMany({ where: { applicationId: owned.id, candidateId: req.candidateId!, publicationId: { in: complete.map(p => p.publicationId) } }, orderBy: { revision: "desc" } });
  return res.json({ revisions });
}));

app.get("/internal/admin/overview", requireStaffRole("Exam admin"), asyncRoute(async (_req, res) => {
  const [candidates, applications, paidPayments, pendingPayments, notificationsWaiting, notificationsDead] = await Promise.all([
    prisma.candidate.count(), prisma.application.count(), prisma.payment.count({ where: { status: "PAID" } }), prisma.payment.count({ where: { status: "PENDING" } }),
    prisma.notificationDelivery.count({ where: { status: { in: ["PENDING", "RETRYING", "PROCESSING"] } } }), prisma.notificationDelivery.count({ where: { status: "DEAD" } }),
  ]);
  return res.json({ metrics: { candidates, applications, paidPayments, pendingPayments, notificationsWaiting, notificationsDead } });
}));

app.get("/internal/admin/payments", requireStaffRole("Finance officer"), asyncRoute(async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(100).parse(req.query.limit);
  const payments = await prisma.payment.findMany({ orderBy: { createdAt: "desc" }, take: limit, include: { application: { include: { candidate: { select: { id: true, name: true, email: true }, } } } } });
  return res.json({ payments });
}));

app.get("/internal/simulators/department/receipts", requireStaffRole("Department officer"), asyncRoute(async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(100).parse(req.query.limit);
  const receipts = await prisma.departmentReceipt.findMany({ orderBy: { acceptedAt: "desc" }, take: limit, select: { id: true, idempotencyKey: true, examId: true, rowCount: true, acceptedAt: true } });
  return res.json({ receipts });
}));

const projectionEntrySchema = z.object({
  applicationId: z.string().uuid(), candidateId: z.string().uuid(), rawMarks: z.number(), normalizedMarks: z.number(), meritRank: z.number().int().positive(),
  correctCount: z.number().int().nonnegative(), wrongCount: z.number().int().nonnegative(), blankCount: z.number().int().nonnegative(), droppedCount: z.number().int().nonnegative(),
  priorRawMarks: z.number().nullable(), rawChange: z.number().nullable(), normalizedChange: z.number().nullable(), priorMeritRank: z.number().int().nullable(),
  markChangeExplanation: z.string().nullable(), answerKeyVersion: z.number().int().positive(),
});

app.post("/internal/results/projections/start", requireOperator, asyncRoute(async (req, res) => {
  const body = z.object({ eventId: z.string().uuid(), publicationId: z.string().uuid(), examId: z.string().min(1).max(40), scoringRunId: z.string().uuid(), publishedAt: z.iso.datetime(), totalCount: z.number().int().positive(), revision: z.number().int().positive(), revisionReason: z.string().trim().min(1).max(1000) }).parse(req.body);
  const projection = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${body.examId}))`;
    const old = await tx.resultProjection.findFirst({ where: { OR: [{ eventId: body.eventId }, { publicationId: body.publicationId }, { examId: body.examId, revision: body.revision }] } });
    if (old) {
      if (old.eventId !== body.eventId || old.publicationId !== body.publicationId || old.examId !== body.examId || old.scoringRunId !== body.scoringRunId || old.publishedAt.toISOString() !== body.publishedAt || old.totalCount !== body.totalCount || old.revision !== body.revision || old.revisionReason !== body.revisionReason) throw Object.assign(new Error("Publication identity or revision metadata conflicts."), { status: 409 });
      return old;
    }
    return tx.resultProjection.create({ data: body });
  });
  return res.json({ projection });
}));

app.get("/internal/results/projections/:eventId", requireOperator, asyncRoute(async (req, res) => {
  const eventId = z.string().uuid().parse(req.params.eventId);
  const projection = await prisma.resultProjection.findUnique({ where: { eventId } });
  if (!projection) return res.status(404).json({ error: "Result projection not found." });
  return res.json({ projection });
}));

app.post("/internal/results/projections/:eventId/page", requireOperator, asyncRoute(async (req, res) => {
  const eventId = z.string().uuid().parse(req.params.eventId);
  const body = z.object({ cursorBefore: z.string().uuid().nullable(), entries: z.array(projectionEntrySchema).min(1).max(500) }).parse(req.body);
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId}))`;
    const projection = await tx.resultProjection.findUnique({ where: { eventId } });
    if (!projection) throw Object.assign(new Error("Result projection not found."), { status: 404 });
    if (projection.status === "COMPLETED") return { stale: true, projection };
    if (projection.cursorApplicationId !== body.cursorBefore) return { stale: true, projection };
    let cursorCheck = body.cursorBefore;
    for (const entry of body.entries) {
      if (cursorCheck && entry.applicationId <= cursorCheck) throw Object.assign(new Error("Result pages must be unique and strictly increasing by application ID."), { status: 409 });
      cursorCheck = entry.applicationId;
    }
    if (projection.processedCount + body.entries.length > projection.totalCount) throw Object.assign(new Error("Result page exceeds declared cohort size."), { status: 409 });
    const applications = await tx.application.findMany({ where: { id: { in: body.entries.map((entry) => entry.applicationId) }, examId: projection.examId }, include: { candidate: { select: { id: true, phone: true } } } });
    const byId = new Map(applications.map((application) => [application.id, application]));
    if (applications.length !== body.entries.length) throw Object.assign(new Error("A result row does not match a candidate application in this service."), { status: 409 });
    for (const entry of body.entries) {
      const application = byId.get(entry.applicationId)!;
      if (application.candidateId !== entry.candidateId) throw Object.assign(new Error(`Candidate ownership mismatch for application ${entry.applicationId}.`), { status: 409 });
      await tx.publishedResult.upsert({ where: { applicationId_publicationId: { applicationId: entry.applicationId, publicationId: projection.publicationId } }, update: {}, create: {
        revision: projection.revision, revisionReason: projection.revisionReason,
        applicationId: entry.applicationId, candidateId: application.candidateId, examId: projection.examId, scoringRunId: projection.scoringRunId, publicationId: projection.publicationId,
        answerKeyVersion: entry.answerKeyVersion, rawMarks: entry.rawMarks, normalizedMarks: entry.normalizedMarks, meritRank: entry.meritRank,
        correctCount: entry.correctCount, wrongCount: entry.wrongCount, blankCount: entry.blankCount, droppedCount: entry.droppedCount,
        priorRawMarks: entry.priorRawMarks, rawChange: entry.rawChange, normalizedChange: entry.normalizedChange, priorMeritRank: entry.priorMeritRank,
        markChangeExplanation: entry.markChangeExplanation, publishedAt: projection.publishedAt,
      } });
    }
    const notifications = body.entries.flatMap((entry) => {
      const application = byId.get(entry.applicationId)!;
      if (!application.candidate.phone) return [];
      const payload = { examId: projection.examId, applicationId: entry.applicationId, normalizedMarks: entry.normalizedMarks, meritRank: entry.meritRank, publicationId: projection.publicationId };
      return (["SMS", "WHATSAPP"] as const).map((channel) => ({ dedupeKey: `result:${projection.publicationId}:${entry.applicationId}:${channel.toLowerCase()}`, candidateId: application.candidateId, applicationId: entry.applicationId, examId: projection.examId, publicationId: projection.publicationId, channel, recipient: application.candidate.phone!, payload }));
    });
    if (notifications.length) await tx.notificationDelivery.createMany({ data: notifications, skipDuplicates: true });
    const departmentPayload = { publicationId: projection.publicationId, examId: projection.examId, publishedAt: projection.publishedAt.toISOString(), results: body.entries.map((entry) => ({ applicationId: entry.applicationId, normalizedMarks: entry.normalizedMarks, meritRank: entry.meritRank })) };
    const cursor = body.entries.at(-1)!.applicationId;
    await tx.departmentDelivery.createMany({ data: [{ dedupeKey: `department:${projection.publicationId}:${cursor}`, publicationId: projection.publicationId, examId: projection.examId, cursor, payload: departmentPayload }], skipDuplicates: true });
    const updated = await tx.resultProjection.update({ where: { eventId }, data: { cursorApplicationId: cursor, processedCount: { increment: body.entries.length }, lastError: null } });
    return { stale: false, projection: updated };
  }, { timeout: 60_000, maxWait: 10_000 });
  return res.json(result);
}));

app.post("/internal/results/projections/:eventId/complete", requireOperator, asyncRoute(async (req, res) => {
  const eventId = z.string().uuid().parse(req.params.eventId);
  const updated = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId}))`;
    const projection = await tx.resultProjection.findUnique({ where: { eventId } });
    if (!projection) throw Object.assign(new Error("Result projection not found."), { status: 404 });
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${projection.examId}))`;
    if (projection.publishedAt > new Date()) throw Object.assign(new Error("Publication release time has not arrived."), { status: 409 });
    const count = await tx.publishedResult.count({ where: { publicationId: projection.publicationId } });
    if (projection.processedCount !== projection.totalCount || count !== projection.totalCount) throw Object.assign(new Error("Result projection is incomplete."), { status: 409 });
    const completed = await tx.resultProjection.update({ where: { eventId }, data: { status: "COMPLETED", lastError: null } });
    const active = await tx.resultRelease.findUnique({ where: { examId: projection.examId } });
    if (!active || active.revision < projection.revision) {
      await tx.resultRelease.upsert({ where: { examId: projection.examId }, create: { examId: projection.examId, publicationId: projection.publicationId, revision: projection.revision }, update: { publicationId: projection.publicationId, revision: projection.revision, activatedAt: new Date() } });
    }
    return completed;
  });
  return res.json({ projection: updated });
}));

app.get("/internal/deliveries/due", requireOperator, asyncRoute(async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit);
  const now = new Date();
  const publicationIds = (await prisma.resultRelease.findMany()).map(r => r.publicationId);
  const [notifications, department] = await Promise.all([
    prisma.notificationDelivery.findMany({ where: { publicationId: { in: publicationIds }, OR: [{ status: { in: ["PENDING", "RETRYING"] }, nextAttemptAt: { lte: now } }, { status: "PROCESSING", leaseExpiresAt: { lt: now } }] }, orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }], take: limit }),
    prisma.departmentDelivery.findMany({ where: { publicationId: { in: publicationIds }, OR: [{ status: { in: ["PENDING", "RETRYING"] }, nextAttemptAt: { lte: now } }, { status: "PROCESSING", leaseExpiresAt: { lt: now } }] }, orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }], take: limit }),
  ]);
  return res.json({ deliveries: [...notifications.map((item) => ({ id: item.id, kind: item.channel.toLowerCase(), dedupeKey: item.dedupeKey })), ...department.map((item) => ({ id: item.id, kind: "department", dedupeKey: item.dedupeKey }))] });
}));

app.post("/internal/deliveries/:kind/:deliveryId/published", requireOperator, asyncRoute(async (req, res) => {
  const kind = z.enum(["sms", "whatsapp", "department"]).parse(req.params.kind);
  const id = z.string().uuid().parse(req.params.deliveryId);
  const now = new Date();
  const where = { id, OR: [{ status: { in: ["PENDING", "RETRYING"] as ("PENDING" | "RETRYING")[] } }, { status: "PROCESSING" as const, leaseExpiresAt: { lt: now } }] };
  const data = { status: "PUBLISHED" as const, workerId: null, leaseExpiresAt: null };
  const update = kind === "department" ? await prisma.departmentDelivery.updateMany({ where, data }) : await prisma.notificationDelivery.updateMany({ where, data });
  return res.json({ published: update.count > 0 });
}));

app.post("/internal/deliveries/:kind/:deliveryId/claim", requireOperator, asyncRoute(async (req, res) => {
  const kind = z.enum(["sms", "whatsapp", "department"]).parse(req.params.kind);
  const id = z.string().uuid().parse(req.params.deliveryId);
  const body = z.object({ workerId: z.string().min(1).max(100) }).parse(req.body);
  const now = new Date();
  const publicationIds = (await prisma.resultRelease.findMany()).map(r => r.publicationId);
  const commonWhere = { id, publicationId: { in: publicationIds }, OR: [{ status: { in: ["PENDING", "PUBLISHED"] as ("PENDING" | "PUBLISHED")[] } }, { status: "RETRYING" as const, nextAttemptAt: { lte: now } }, { status: "PROCESSING" as const, leaseExpiresAt: { lt: now } }] };
  const data = { status: "PROCESSING" as const, workerId: body.workerId, leaseExpiresAt: new Date(now.getTime() + 60_000), attempts: { increment: 1 } };
  const changed = kind === "department" ? await prisma.departmentDelivery.updateMany({ where: commonWhere, data }) : await prisma.notificationDelivery.updateMany({ where: { ...commonWhere, ...(kind === "sms" ? { channel: "SMS" as const } : { channel: "WHATSAPP" as const }) }, data });
  if (!changed.count) return res.status(409).json({ error: "Delivery is already leased or not ready." });
  const delivery = kind === "department" ? await prisma.departmentDelivery.findUnique({ where: { id } }) : await prisma.notificationDelivery.findUnique({ where: { id } });
  if (!delivery) return res.status(404).json({ error: "Delivery not found." });
  return res.json({ delivery });
}));

app.post("/internal/deliveries/:kind/:deliveryId/delivered", requireOperator, asyncRoute(async (req, res) => {
  const kind = z.enum(["sms", "whatsapp", "department"]).parse(req.params.kind);
  const id = z.string().uuid().parse(req.params.deliveryId);
  const body = z.object({ workerId: z.string().min(1).max(100) }).parse(req.body);
  const where = { id, status: "PROCESSING" as const, workerId: body.workerId };
  const update = kind === "department" ? await prisma.departmentDelivery.updateMany({ where, data: { status: "DELIVERED", sentAt: new Date(), workerId: null, leaseExpiresAt: null, lastError: null } }) : await prisma.notificationDelivery.updateMany({ where, data: { status: "DELIVERED", sentAt: new Date(), workerId: null, leaseExpiresAt: null, lastError: null } });
  if (!update.count) return res.status(409).json({ error: "Delivery lease is no longer owned." });
  return res.json({ status: "DELIVERED" });
}));

app.post("/internal/deliveries/:kind/:deliveryId/failed", requireOperator, asyncRoute(async (req, res) => {
  const kind = z.enum(["sms", "whatsapp", "department"]).parse(req.params.kind);
  const id = z.string().uuid().parse(req.params.deliveryId);
  const body = z.object({ workerId: z.string().min(1).max(100), message: z.string().max(1000) }).parse(req.body);
  const delivery = kind === "department" ? await prisma.departmentDelivery.findUnique({ where: { id } }) : await prisma.notificationDelivery.findUnique({ where: { id } });
  if (!delivery || delivery.status !== "PROCESSING" || delivery.workerId !== body.workerId) return res.status(409).json({ error: "Delivery lease is no longer owned." });
  const dead = delivery.attempts >= 5;
  const delay = Math.min(60_000, notificationRetryBaseMs * (2 ** Math.max(0, delivery.attempts - 1)));
  const nextAttemptAt = new Date(Date.now() + delay);
  const data = { status: dead ? "DEAD" as const : "RETRYING" as const, workerId: null, leaseExpiresAt: null, lastError: body.message, nextAttemptAt };
  if (kind === "department") await prisma.departmentDelivery.update({ where: { id }, data });
  else await prisma.notificationDelivery.update({ where: { id }, data });
  return res.json({ status: dead ? "DEAD" : "RETRYING", attempts: delivery.attempts, nextAttemptAt: dead ? null : new Date(Date.now() + delay).toISOString() });
}));

app.post("/internal/simulators/:channel/deliver", requireOperator, asyncRoute(async (req, res) => {
  const provider = z.enum(["sms", "whatsapp"]).parse(req.params.channel);
  const body = z.object({ dedupeKey: z.string().min(1).max(200), recipient: z.string().min(1).max(254), payload: z.record(z.string(), z.unknown()) }).parse(req.body);
  if (req.header("x-simulator-failure") === "true" || body.recipient.toLowerCase().includes("fail")) return res.status(503).json({ accepted: false, error: "Simulated provider failure." });
  const serialized = JSON.stringify({ recipient: body.recipient, payload: body.payload });
  const payloadHash = createHash("sha256").update(serialized).digest("hex");
  const inserted = await prisma.simulatorReceipt.createMany({ data: [{ idempotencyKey: body.dedupeKey, provider: provider.toUpperCase(), recipient: body.recipient, payloadHash, payload: body.payload as never }], skipDuplicates: true });
  const receipt = await prisma.simulatorReceipt.findUniqueOrThrow({ where: { idempotencyKey: body.dedupeKey } });
  if (receipt.provider !== provider.toUpperCase() || receipt.payloadHash !== payloadHash) return res.status(409).json({ accepted: false, error: "Idempotency key was reused with different delivery content." });
  return res.json({ accepted: true, duplicate: inserted.count === 0, provider, receiptId: receipt.id, acceptedAt: receipt.acceptedAt });
}));

app.post("/internal/simulators/department/results", requireOperator, asyncRoute(async (req, res) => {
  const body = z.object({ dedupeKey: z.string().min(1).max(200), examId: z.string().min(1).max(40), payload: z.record(z.string(), z.unknown()) }).parse(req.body);
  if (req.header("x-simulator-failure") === "true") return res.status(503).json({ accepted: false, error: "Simulated department endpoint failure." });
  const rows = Array.isArray(body.payload.results) ? body.payload.results : [];
  const serialized = JSON.stringify({ examId: body.examId, payload: body.payload });
  const payloadHash = createHash("sha256").update(serialized).digest("hex");
  const inserted = await prisma.departmentReceipt.createMany({ data: [{ idempotencyKey: body.dedupeKey, examId: body.examId, rowCount: rows.length, payloadHash, payload: body.payload as never }], skipDuplicates: true });
  const receipt = await prisma.departmentReceipt.findUniqueOrThrow({ where: { idempotencyKey: body.dedupeKey } });
  if (receipt.examId !== body.examId || receipt.payloadHash !== payloadHash) return res.status(409).json({ accepted: false, error: "Idempotency key was reused with a different result batch." });
  return res.json({ accepted: true, duplicate: inserted.count === 0, receiptId: receipt.id, rowCount: receipt.rowCount });
}));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid request.", details: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) });
  const status = (error as { status?: number }).status;
  if (status) return res.status(status).json({ error: (error as Error).message });
  console.error(error);
  return res.status(500).json({ error: "Internal server error." });
});

export { app };
export async function closeDatabase() { await prisma.$disconnect(); }




