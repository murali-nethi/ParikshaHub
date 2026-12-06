import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { prisma } from "./db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { ensureBucket, minioBucket, s3 } from "./objectStore.js";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const maxFileBytes = 50 * 1024 * 1024;
const allowedTypes = new Set(["application/pdf", "image/jpeg", "image/png"]);
type QrClaims = { applicationId: string; cardVersion: number };

const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

export function createAnswerSheetRouter(requireOperator: RequestHandler) {
  const router = Router();
  router.use(requireOperator);

  router.post("/internal/scanning-hub/batches", asyncRoute(async (req, res) => {
    const body = z.object({ scanHubId: z.string().trim().min(1).max(60), batchId: z.string().trim().min(1).max(120), examCode: z.string().trim().min(1).max(40), expectedSheets: z.number().int().min(1).max(100_000) }).parse(req.body);
    const existing = await prisma.answerSheetBatch.findUnique({ where: { batchId: body.batchId } });
    if (existing) {
      if (existing.examCode !== body.examCode || existing.expectedSheets !== body.expectedSheets) return res.status(409).json({ error: "This batch ID already has a different manifest." });
      return res.status(200).json({ batch: existing, replayed: true });
    }
    try {
      const batch = await prisma.answerSheetBatch.create({ data: body });
      return res.status(201).json({ batch, replayed: false });
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      const winner = await prisma.answerSheetBatch.findUnique({ where: { batchId: body.batchId } });
      if (winner && winner.examCode === body.examCode && winner.expectedSheets === body.expectedSheets) return res.status(200).json({ batch: winner, replayed: true });
      return res.status(409).json({ error: "This batch ID already has a different manifest." });
    }
  }));

  router.get("/internal/scanning-hub/batches/:batchId", asyncRoute(async (req, res) => {
    const batch = await prisma.answerSheetBatch.findUnique({ where: { batchId: String(req.params.batchId) }, include: { uploads: { orderBy: { batchIndex: "asc" }, select: { batchIndex: true, scanHubId: true, scanId: true, applicationId: true, status: true, expectedSize: true, receivedSize: true } } } });
    if (!batch) return res.status(404).json({ error: "Scan batch not found." });
    return res.json({ batch, receivedSheets: batch.uploads.length, missingIndexes: Array.from({ length: batch.expectedSheets }, (_, index) => index + 1).filter((index) => !batch.uploads.some((upload) => upload.batchIndex === index)), ingestedSheets: batch.uploads.filter((upload) => ["INGESTED", "DUPLICATE"].includes(upload.status)).length, reviewSheets: batch.uploads.filter((upload) => upload.status === "REVIEW").length });
  }));

  router.post("/internal/scanning-hub/uploads", asyncRoute(async (req, res) => {
    const body = z.object({
      scanHubId: z.string().trim().min(1).max(60), scanId: z.string().trim().min(1).max(120),
      batchId: z.string().trim().min(1).max(120), batchIndex: z.number().int().min(1), batchSize: z.number().int().min(1).max(100_000),
      examCode: z.string().trim().min(1).max(40), qrToken: z.string().min(1).max(2000),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), expectedSize: z.number().int().min(1).max(maxFileBytes),
      chunkSize: z.number().int().min(1).max(10 * 1024 * 1024),
      expectedParts: z.number().int().min(1).max(64), contentType: z.string().refine((value) => allowedTypes.has(value), "Use PDF, JPEG, or PNG."),
      responses: z.array(z.string().trim().min(1).max(12).nullable()).length(150).optional(),
    }).parse(req.body);
    if (body.batchIndex > body.batchSize) return res.status(400).json({ error: "Batch item index exceeds the declared batch size." });
    if (Math.ceil(body.expectedSize / body.chunkSize) !== body.expectedParts) return res.status(400).json({ error: "Part count must match the declared file size and chunk size." });
    const batch = await prisma.answerSheetBatch.findUnique({ where: { batchId: body.batchId } });
    if (!batch) return res.status(404).json({ error: "Create the scan batch manifest before uploading sheets." });
    if (batch.examCode !== body.examCode || batch.expectedSheets !== body.batchSize) return res.status(409).json({ error: "Upload metadata does not match the batch manifest." });
    const verification = await verifyQr(body.qrToken, body.examCode);
    const candidate = await prisma.answerSheetUpload.findUnique({ where: { batchId_batchIndex: { batchId: body.batchId, batchIndex: body.batchIndex } } });
    if (candidate) {
      const sameSession = candidate.examCode === body.examCode && candidate.applicationId === verification.applicationId && candidate.cardVersion === verification.cardVersion && candidate.expectedSha256 === body.expectedSha256 && candidate.expectedSize === body.expectedSize && candidate.chunkSize === body.chunkSize && candidate.expectedParts === body.expectedParts && candidate.contentType === body.contentType && JSON.stringify(candidate.responses) === JSON.stringify(body.responses ?? null);
      if (!sameSession) return res.status(409).json({ error: "This batch item already contains a different upload." });
      return res.status(200).json({ upload: { id: candidate.id, status: candidate.status, applicationId: candidate.applicationId, verificationError: candidate.verificationError, objectKey: candidate.objectKey }, resumed: true });
    }
    const scanIdTaken = await prisma.answerSheetUpload.findUnique({ where: { scanHubId_scanId: { scanHubId: body.scanHubId, scanId: body.scanId } } });
    if (scanIdTaken) return res.status(409).json({ error: "This scan ID already belongs to a different batch item." });
    await ensureBucket();
    try {
      const upload = await prisma.answerSheetUpload.create({ data: {
        scanHubId: body.scanHubId, scanId: body.scanId, batchId: body.batchId, batchIndex: body.batchIndex, batchSize: body.batchSize, examCode: body.examCode,
        applicationId: verification.applicationId, cardVersion: verification.cardVersion,
        expectedSha256: body.expectedSha256, expectedSize: body.expectedSize, chunkSize: body.chunkSize, expectedParts: body.expectedParts,
        contentType: body.contentType, verificationError: verification.error, responses: body.responses,
      } });
      return res.status(201).json({ upload: { id: upload.id, status: upload.status, applicationId: upload.applicationId, verificationError: upload.verificationError }, resumed: false });
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      const winner = await prisma.answerSheetUpload.findUnique({ where: { batchId_batchIndex: { batchId: body.batchId, batchIndex: body.batchIndex } } });
      if (!winner) return res.status(409).json({ error: "This scan ID already belongs to a different batch item." });
      const sameSession = winner.examCode === body.examCode && winner.applicationId === verification.applicationId && winner.cardVersion === verification.cardVersion && winner.expectedSha256 === body.expectedSha256 && winner.expectedSize === body.expectedSize && winner.chunkSize === body.chunkSize && winner.expectedParts === body.expectedParts && winner.contentType === body.contentType && JSON.stringify(winner.responses) === JSON.stringify(body.responses ?? null);
      if (!sameSession) return res.status(409).json({ error: "This batch item already contains a different upload." });
      return res.status(200).json({ upload: { id: winner.id, status: winner.status, applicationId: winner.applicationId, verificationError: winner.verificationError, objectKey: winner.objectKey }, resumed: true });
    }
  }));

  router.get("/internal/scanning-hub/uploads/:uploadId", asyncRoute(async (req, res) => {
    const upload = await prisma.answerSheetUpload.findUnique({ where: { id: String(req.params.uploadId) }, include: { chunks: { orderBy: { partNumber: "asc" }, select: { partNumber: true, sha256: true, sizeBytes: true } } } });
    if (!upload) return res.status(404).json({ error: "Upload session not found." });
    const received = new Set(upload.chunks.map((chunk) => chunk.partNumber));
    return res.json({ upload: { id: upload.id, status: upload.status, expectedParts: upload.expectedParts, receivedParts: upload.chunks.map((chunk) => chunk.partNumber), missingParts: Array.from({ length: upload.expectedParts }, (_, index) => index + 1).filter((part) => !received.has(part)), receivedBytes: upload.chunks.reduce((total, chunk) => total + chunk.sizeBytes, 0), expectedSize: upload.expectedSize, applicationId: upload.applicationId, verificationError: upload.verificationError, objectKey: upload.objectKey, lastError: upload.lastError } });
  }));

  router.put("/internal/scanning-hub/uploads/:uploadId/chunks/:partNumber", express.raw({ type: "application/octet-stream", limit: "10mb" }), asyncRoute(async (req, res) => {
    const uploadId = String(req.params.uploadId);
    const partNumber = Number(req.params.partNumber);
    if (!Number.isInteger(partNumber) || partNumber < 1) return res.status(400).json({ error: "Part numbers start at 1." });
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "Send a non-empty application/octet-stream chunk." });
    const upload = await prisma.answerSheetUpload.findUnique({ where: { id: uploadId } });
    if (!upload) return res.status(404).json({ error: "Upload session not found." });
    if (upload.status !== "UPLOADING") return res.status(409).json({ error: `Upload is ${upload.status}.` });
    if (partNumber > upload.expectedParts) return res.status(400).json({ error: "Part number exceeds the declared part count." });
    if (req.body.length > 10 * 1024 * 1024) return res.status(413).json({ error: "Chunks are limited to 10 MiB." });
    const expectedPartSize = partNumber === upload.expectedParts ? upload.expectedSize - upload.chunkSize * (upload.expectedParts - 1) : upload.chunkSize;
    if (req.body.length !== expectedPartSize) return res.status(400).json({ error: `Part ${partNumber} must contain exactly ${expectedPartSize} bytes.` });
    const sha256 = createHash("sha256").update(req.body).digest("hex");
    const existing = await prisma.answerSheetChunk.findUnique({ where: { uploadId_partNumber: { uploadId, partNumber } } });
    if (existing) {
      if (existing.sha256 !== sha256 || existing.sizeBytes !== req.body.length) return res.status(409).json({ error: "This part number already contains different bytes." });
      return res.status(200).json({ partNumber, sha256, received: true, duplicate: true });
    }
    const objectKey = `answer-sheets/staging/${uploadId}/parts/${partNumber}/${sha256}`;
    await s3.send(new PutObjectCommand({ Bucket: minioBucket, Key: objectKey, Body: req.body, ContentType: "application/octet-stream" }));
    try {
      await prisma.answerSheetChunk.create({ data: { uploadId, partNumber, sha256, sizeBytes: req.body.length, objectKey } });
      return res.status(201).json({ partNumber, sha256, received: true, duplicate: false });
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      const persisted = await prisma.answerSheetChunk.findUniqueOrThrow({ where: { uploadId_partNumber: { uploadId, partNumber } } });
      if (persisted.sha256 !== sha256 || persisted.sizeBytes !== req.body.length) {
        if (persisted.objectKey !== objectKey) await s3.send(new DeleteObjectCommand({ Bucket: minioBucket, Key: objectKey })).catch(() => undefined);
        return res.status(409).json({ error: "This part number already contains different bytes." });
      }
      return res.status(200).json({ partNumber, sha256, received: true, duplicate: true });
    }
  }));

  router.post("/internal/scanning-hub/uploads/:uploadId/complete", asyncRoute(async (req, res) => {
    const uploadId = String(req.params.uploadId);
    let upload = await prisma.answerSheetUpload.findUnique({ where: { id: uploadId }, include: { chunks: { orderBy: { partNumber: "asc" } }, answerSheet: true, review: true } });
    if (!upload) return res.status(404).json({ error: "Upload session not found." });
    if (["INGESTED", "DUPLICATE", "REVIEW", "FAILED"].includes(upload.status)) return res.json({ status: upload.status, objectKey: upload.objectKey, answerSheet: upload.answerSheet, review: upload.review });
    const now = new Date();
    const lease = await prisma.answerSheetUpload.updateMany({ where: { id: uploadId, OR: [{ status: "UPLOADING" }, { status: "FINALIZING", finalizeLeaseExpiresAt: { lt: now } }] }, data: { status: "FINALIZING", finalizeLeaseExpiresAt: new Date(now.getTime() + 120_000), lastError: null } });
    if (!lease.count) {
      upload = await prisma.answerSheetUpload.findUniqueOrThrow({ where: { id: uploadId }, include: { chunks: true, answerSheet: true, review: true } });
      if (["INGESTED", "DUPLICATE", "REVIEW", "FAILED"].includes(upload.status)) return res.json({ status: upload.status, objectKey: upload.objectKey, answerSheet: upload.answerSheet, review: upload.review });
      return res.status(202).json({ status: upload.status, message: "Another worker is finalizing this sheet." });
    }
    if (upload.chunks.length !== upload.expectedParts || upload.chunks.some((chunk, index) => chunk.partNumber !== index + 1)) {
      await prisma.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "UPLOADING", finalizeLeaseExpiresAt: null } });
      return res.status(409).json({ error: "Upload is incomplete.", missingParts: Array.from({ length: upload.expectedParts }, (_, index) => index + 1).filter((part) => !upload!.chunks.some((chunk) => chunk.partNumber === part)) });
    }
    try {
      const chunks: Buffer[] = [];
      for (const chunk of upload.chunks) {
        const object = await s3.send(new GetObjectCommand({ Bucket: minioBucket, Key: chunk.objectKey }));
        if (!object.Body) throw new Error(`Stored chunk ${chunk.partNumber} is empty.`);
        const bytes = Buffer.from(await object.Body.transformToByteArray());
        if (bytes.length !== chunk.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== chunk.sha256) throw new Error(`Stored chunk ${chunk.partNumber} failed integrity validation.`);
        chunks.push(bytes);
      }
      const content = Buffer.concat(chunks);
      if (content.length !== upload.expectedSize) {
        await prisma.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "UPLOADING", finalizeLeaseExpiresAt: null, lastError: "Received byte count does not match the declared size." } });
        return res.status(409).json({ error: "Received byte count does not match the declared size.", receivedBytes: content.length, expectedSize: upload.expectedSize });
      }
      const sha256 = createHash("sha256").update(content).digest("hex");
      const contentError = validateContent(upload.contentType, content);
      await prisma.answerSheetUpload.update({ where: { id: uploadId }, data: { actualSha256: sha256, receivedSize: content.length } });
      let reviewReason = upload.verificationError;
      if (sha256 !== upload.expectedSha256) reviewReason ??= "Whole-file checksum did not match the scanning hub manifest.";
      if (contentError) reviewReason ??= contentError;

      if (!reviewReason && upload.applicationId) {
        const existing = await prisma.answerSheet.findUnique({ where: { applicationId: upload.applicationId } });
        if (existing) {
          if (existing.sha256 === sha256) {
            await prisma.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "DUPLICATE", objectKey: existing.objectKey, finalizeLeaseExpiresAt: null } });
            if (upload.batchId) await updateBatchStatus(upload.batchId);
            await removeChunks(upload.chunks.map((chunk) => chunk.objectKey));
            return res.json({ status: "DUPLICATE", duplicateOf: existing.id, objectKey: existing.objectKey });
          }
          reviewReason = "A different answer sheet has already been ingested for this application.";
        }
      }

      if (reviewReason || !upload.applicationId || upload.cardVersion === null) {
        const objectKey = `answer-sheets/review/${uploadId}/${sha256}.${extensionFor(upload.contentType)}`;
        await s3.send(new PutObjectCommand({ Bucket: minioBucket, Key: objectKey, Body: content, ContentType: upload.contentType, Metadata: { sha256, scanid: upload.scanId } }));
        const review = await prisma.$transaction(async (tx) => {
          const record = await tx.answerSheetReview.upsert({ where: { uploadId }, create: { uploadId, applicationId: upload.applicationId, reason: reviewReason ?? "QR identity could not be verified." }, update: { reason: reviewReason ?? "QR identity could not be verified." } });
          await tx.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "REVIEW", objectKey, finalizeLeaseExpiresAt: null } });
          return record;
        });
        await removeChunks(upload.chunks.map((chunk) => chunk.objectKey));
        if (upload.batchId) await updateBatchStatus(upload.batchId);
        return res.status(202).json({ status: "REVIEW", reason: review.reason, reviewId: review.id, objectKey });
      }

      const objectKey = `answer-sheets/${upload.examCode}/${upload.applicationId}/${sha256}.${extensionFor(upload.contentType)}`;
      await s3.send(new PutObjectCommand({ Bucket: minioBucket, Key: objectKey, Body: content, ContentType: upload.contentType, Metadata: { sha256, applicationid: upload.applicationId, cardversion: String(upload.cardVersion) } }));
      try {
        const sheet = await prisma.$transaction(async (tx) => {
          const created = await tx.answerSheet.create({ data: { applicationId: upload!.applicationId!, uploadId, examCode: upload!.examCode, cardVersion: upload!.cardVersion!, sha256, sizeBytes: content.length, objectKey, responses: upload!.responses as Prisma.InputJsonValue | undefined } });
          await tx.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "INGESTED", objectKey, finalizeLeaseExpiresAt: null } });
          return created;
        });
        await removeChunks(upload.chunks.map((chunk) => chunk.objectKey));
        if (upload.batchId) await updateBatchStatus(upload.batchId);
        return res.status(201).json({ status: "INGESTED", answerSheet: sheet });
      } catch (error) {
        if ((error as { code?: string }).code !== "P2002") throw error;
        const existing = await prisma.answerSheet.findUnique({ where: { applicationId: upload.applicationId } });
        if (existing?.sha256 === sha256) {
          await prisma.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "DUPLICATE", objectKey: existing.objectKey, finalizeLeaseExpiresAt: null } });
          if (upload.batchId) await updateBatchStatus(upload.batchId);
          await removeChunks(upload.chunks.map((chunk) => chunk.objectKey));
          return res.json({ status: "DUPLICATE", duplicateOf: existing.id, objectKey: existing.objectKey });
        }
        const conflictReason = "A different answer sheet was ingested concurrently for this application.";
        const reviewKey = `answer-sheets/review/${uploadId}/${sha256}.${extensionFor(upload.contentType)}`;
        await s3.send(new PutObjectCommand({ Bucket: minioBucket, Key: reviewKey, Body: content, ContentType: upload.contentType, Metadata: { sha256, applicationid: upload.applicationId } }));
        const review = await prisma.$transaction(async (tx) => {
          const record = await tx.answerSheetReview.upsert({ where: { uploadId }, create: { uploadId, applicationId: upload!.applicationId, answerSheetId: existing?.id, reason: conflictReason }, update: { answerSheetId: existing?.id, reason: conflictReason } });
          await tx.answerSheetUpload.update({ where: { id: uploadId }, data: { status: "REVIEW", objectKey: reviewKey, finalizeLeaseExpiresAt: null } });
          return record;
        });
        await removeChunks(upload.chunks.map((chunk) => chunk.objectKey));
        if (upload.batchId) await updateBatchStatus(upload.batchId);
        return res.status(202).json({ status: "REVIEW", reason: review.reason, reviewId: review.id, objectKey: reviewKey });
      }
    } catch (error) {
      await prisma.answerSheetUpload.updateMany({ where: { id: uploadId, status: "FINALIZING" }, data: { status: "UPLOADING", finalizeLeaseExpiresAt: null, lastError: String(error).slice(0, 1000) } }).catch(() => undefined);
      throw error;
    }
  }));

  router.get("/internal/answer-sheets/reviews", asyncRoute(async (req, res) => {
    const status = z.enum(["OPEN", "ACCEPTED", "REJECTED"]).default("OPEN").parse(req.query.status);
    const reviews = await prisma.answerSheetReview.findMany({ where: { status }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 200, include: { upload: { select: { scanHubId: true, scanId: true, examCode: true, applicationId: true, expectedSha256: true, expectedSize: true, objectKey: true, verificationError: true, createdAt: true } }, answerSheet: { select: { id: true, sha256: true, objectKey: true } } } });
    const visible = await Promise.all(reviews.map(async (review) => ({ ...review, downloadUrl: review.upload.objectKey ? await getSignedUrl(s3, new GetObjectCommand({ Bucket: minioBucket, Key: review.upload.objectKey }), { expiresIn: 300 }) : null })));
    return res.json({ reviews: visible });
  }));

  router.post("/internal/answer-sheets/reviews/:reviewId/decision", asyncRoute(async (req, res) => {
    const body = z.object({ decision: z.enum(["ACCEPTED", "REJECTED"]), reviewerId: z.string().trim().min(1).max(100), applicationId: z.string().uuid().optional(), notes: z.string().max(1000).optional(), responses: z.array(z.string().trim().min(1).max(12).nullable()).length(150).optional() }).parse(req.body);
    const review = await prisma.answerSheetReview.findUnique({ where: { id: String(req.params.reviewId) }, include: { upload: true } });
    if (!review) return res.status(404).json({ error: "Review case not found." });
    if (review.status !== "OPEN") return res.status(409).json({ error: `Review case is already ${review.status}.` });
    if (body.decision === "REJECTED") {
      const updated = await prisma.answerSheetReview.update({ where: { id: review.id }, data: { status: "REJECTED", reviewedBy: body.reviewerId, reviewedAt: new Date(), notes: body.notes } });
      return res.json({ review: updated });
    }
    const applicationId = review.applicationId ?? body.applicationId;
    if (!applicationId) return res.status(400).json({ error: "Provide the application ID when the scan QR could not be verified." });
    const card = await prisma.admitCard.findUnique({ where: { applicationId }, select: { applicationId: true, examCode: true, cardVersion: true, status: true } });
    if (!card || card.status !== "READY" || card.examCode !== review.upload.examCode) return res.status(400).json({ error: "The application has no READY admit card for this exam." });
    if (!review.upload.objectKey) return res.status(409).json({ error: "The scanned image is not available for review." });
    try {
      const result = await prisma.$transaction(async (tx) => {
        const responses = body.responses ?? review.upload.responses;
        const sheet = await tx.answerSheet.create({ data: { applicationId, uploadId: review.uploadId, examCode: card.examCode, cardVersion: card.cardVersion, sha256: review.upload.actualSha256 ?? review.upload.expectedSha256, sizeBytes: review.upload.receivedSize ?? review.upload.expectedSize, objectKey: review.upload.objectKey!, status: "ACCEPTED", responses: responses as Prisma.InputJsonValue | undefined } });
        const updated = await tx.answerSheetReview.update({ where: { id: review.id }, data: { status: "ACCEPTED", applicationId, answerSheetId: sheet.id, reviewedBy: body.reviewerId, reviewedAt: new Date(), notes: body.notes } });
        await tx.answerSheetUpload.update({ where: { id: review.uploadId }, data: { status: "INGESTED", applicationId, cardVersion: card.cardVersion } });
        return { sheet, review: updated };
      });
      if (review.upload.batchId) await updateBatchStatus(review.upload.batchId);
      return res.json(result);
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") return res.status(409).json({ error: "An answer sheet is already ingested for this application or scan." });
      throw error;
    }
  }));

  router.get("/internal/answer-sheets/:applicationId", asyncRoute(async (req, res) => {
    const answerSheet = await prisma.answerSheet.findUnique({ where: { applicationId: String(req.params.applicationId) }, select: { id: true, applicationId: true, examCode: true, cardVersion: true, sha256: true, sizeBytes: true, objectKey: true, status: true, scannedAt: true } });
    if (!answerSheet) return res.status(404).json({ error: "Answer sheet not found." });
    return res.json({ answerSheet });
  }));

  return router;
}

async function verifyQr(token: string, requestedExamCode: string): Promise<{ applicationId: string | null; cardVersion: number | null; error: string | null }> {
  const secret = process.env.ADMIT_CARD_QR_SECRET;
  if (!secret) throw Object.assign(new Error("ADMIT_CARD_QR_SECRET is not configured."), { status: 503 });
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return { applicationId: null, cardVersion: null, error: "QR code format is invalid." };
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return { applicationId: null, cardVersion: null, error: "QR signature is invalid." };
  let claims: QrClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as QrClaims;
    if (typeof claims.applicationId !== "string" || !Number.isInteger(claims.cardVersion)) throw new Error("Invalid QR claims");
  } catch { return { applicationId: null, cardVersion: null, error: "QR payload is invalid." }; }
  const card = await prisma.admitCard.findUnique({ where: { applicationId: claims.applicationId }, select: { examCode: true, cardVersion: true, status: true } });
  if (!card || card.status !== "READY" || card.cardVersion !== claims.cardVersion) return { applicationId: null, cardVersion: null, error: "QR does not match a current READY admit card." };
  if (card.examCode !== requestedExamCode) return { applicationId: null, cardVersion: null, error: "QR exam code does not match the scanning hub manifest." };
  return { applicationId: claims.applicationId, cardVersion: claims.cardVersion, error: null };
}

function validateContent(contentType: string, body: Buffer): string | null {
  const valid = contentType === "application/pdf" ? body.subarray(0, 5).toString("ascii") === "%PDF-"
    : contentType === "image/jpeg" ? body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff
    : body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return valid ? null : `Uploaded bytes do not match ${contentType}.`;
}

function extensionFor(contentType: string) { return contentType === "application/pdf" ? "pdf" : contentType === "image/jpeg" ? "jpg" : "png"; }

async function removeChunks(keys: string[]) {
  await Promise.all(keys.map((Key) => s3.send(new DeleteObjectCommand({ Bucket: minioBucket, Key })).catch((error) => console.warn("Could not remove staged scan chunk:", error))));
}

async function updateBatchStatus(batchId: string) {
  const batch = await prisma.answerSheetBatch.findUnique({ where: { batchId }, include: { uploads: { select: { status: true } } } });
  if (!batch) return;
  if (batch.uploads.length < batch.expectedSheets || batch.uploads.some((upload) => ["UPLOADING", "FINALIZING"].includes(upload.status))) {
    if (batch.status !== "RECEIVING") await prisma.answerSheetBatch.update({ where: { batchId }, data: { status: "RECEIVING" } });
    return;
  }
  const status = batch.uploads.some((upload) => upload.status === "REVIEW" || upload.status === "FAILED") ? "REVIEW" : "COMPLETED";
  if (batch.status !== status) await prisma.answerSheetBatch.update({ where: { batchId }, data: { status } });
}
