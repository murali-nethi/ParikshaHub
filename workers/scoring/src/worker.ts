import os from "node:os";
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import amqp, { type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { Pool } from "pg";
import { PrismaClient, type Prisma } from "../../../services/exam-service/generated/prisma/client.js";
import { calculateRawScore, compareKeyAwards, type QuestionKey, type KeyQuestionChange } from "../../../services/exam-service/src/scoringLogic.js";

const MAIN_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "scoring.jobs";
const MAIN_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "scoring.runs";
const RETRY_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "scoring.retry";
const RETRY_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "scoring.runs.retry";
const DEAD_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "scoring.dead";
const DEAD_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "scoring.runs.dead";
const ROUTING_KEY = "score";
const BATCH_SIZE = 400;

type Options = { rabbitUrl?: string; databaseUrl?: string; workerId?: string; retryDelayMs?: number; prefetch?: number };
type ScoreMessage = { runId: string };

export async function startScoringWorker(options: Options = {}) {
  const pool = new Pool({ connectionString: options.databaseUrl ?? process.env.EXAM_DATABASE_URL, max: 8 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const workerId = options.workerId ?? `${os.hostname()}-${process.pid}-${randomUUID()}`;
  const connection = await amqp.connect(options.rabbitUrl ?? process.env.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672");
  const channel = await connection.createConfirmChannel();
  await topology(channel, options.retryDelayMs ?? Number(process.env.SCORING_RETRY_DELAY_MS ?? 5000));
  await channel.prefetch(options.prefetch ?? 1);
  let stopped = false;
  let dispatching = false;

  const publish = (exchange: string, payload: unknown, headers: Record<string, unknown> = {}) => new Promise<void>((resolve, reject) => {
    channel.publish(exchange, ROUTING_KEY, Buffer.from(JSON.stringify(payload)), { persistent: true, contentType: "application/json", headers }, (error) => error ? reject(error) : resolve());
  });

  const dispatch = async () => {
    if (stopped || dispatching) return;
    dispatching = true;
    try {
      const runs = await prisma.scoringRun.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, take: 100, select: { id: true } });
      for (const run of runs) {
        await publish(MAIN_EXCHANGE, { runId: run.id });
        await channel.waitForConfirms();
        await prisma.scoringRun.updateMany({ where: { id: run.id, status: "PENDING" }, data: { status: "PUBLISHED" } });
      }
    } catch (error) { console.error("Scoring dispatcher error:", error); }
    finally { dispatching = false; }
  };

  const onMessage = async (message: ConsumeMessage | null) => {
    if (!message) return;
    let payload: ScoreMessage;
    try { payload = JSON.parse(message.content.toString("utf8")) as ScoreMessage; if (!payload.runId) throw new Error("Missing runId"); }
    catch { channel.nack(message, false, false); return; }
    const retryCount = Number(message.properties.headers?.["x-retry-count"] ?? 0);
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const now = new Date();
      const claim = await prisma.scoringRun.updateMany({ where: { id: payload.runId, OR: [{ status: { in: ["PENDING", "PUBLISHED"] } }, { status: { in: ["PROCESSING", "FINALIZING"] }, leaseExpiresAt: { lt: now } }] }, data: { status: "PROCESSING", workerId, leaseExpiresAt: new Date(now.getTime() + 60_000), attempts: { increment: 1 }, lastError: null } });
      if (!claim.count) {
        const current = await prisma.scoringRun.findUnique({ where: { id: payload.runId }, select: { status: true, leaseExpiresAt: true } });
        if (!current || ["COMPLETED", "FAILED"].includes(current.status)) { channel.ack(message); return; }
        await publish(RETRY_EXCHANGE, { runId: payload.runId }, { "x-retry-count": retryCount + 1 });
        await channel.waitForConfirms(); channel.ack(message); return;
      }
      heartbeat = setInterval(() => { void prisma.scoringRun.updateMany({ where: { id: payload.runId, workerId, status: { in: ["PROCESSING", "FINALIZING"] } }, data: { leaseExpiresAt: new Date(Date.now() + 60_000) } }).catch((error) => console.error("Scoring lease heartbeat failed:", error)); }, 15_000);
      await scoreRun(prisma, payload.runId, workerId);
      channel.ack(message);
    } catch (error) {
      const detail = String(error).slice(0, 1000);
      console.error(`Scoring run ${payload.runId} failed:`, error);
      await prisma.scoringRun.updateMany({ where: { id: payload.runId, workerId }, data: { status: retryCount >= 9 ? "FAILED" : "PUBLISHED", workerId: null, leaseExpiresAt: null, lastError: detail } }).catch(() => undefined);
      if (retryCount >= 9) {
        await publish(DEAD_EXCHANGE, { runId: payload.runId }, { "x-retry-count": retryCount + 1, "x-last-error": detail.slice(0, 500) });
      } else await publish(RETRY_EXCHANGE, { runId: payload.runId }, { "x-retry-count": retryCount + 1 });
      await channel.waitForConfirms(); channel.ack(message);
    } finally { if (heartbeat) clearInterval(heartbeat); }
  };

  const consumer = await channel.consume(MAIN_QUEUE, (message) => { void onMessage(message); }, { noAck: false });
  await dispatch();
  const timer = setInterval(() => { void dispatch(); }, 2000);
  return {
    workerId,
    async stop() { stopped = true; clearInterval(timer); await channel.cancel(consumer.consumerTag).catch(() => undefined); await channel.close().catch(() => undefined); await connection.close().catch(() => undefined); await prisma.$disconnect(); await pool.end(); },
  };
}

async function topology(channel: ConfirmChannel, retryDelayMs: number) {
  await channel.assertExchange(MAIN_EXCHANGE, "direct", { durable: true });
  await channel.assertExchange(RETRY_EXCHANGE, "direct", { durable: true });
  await channel.assertExchange(DEAD_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(MAIN_QUEUE, { durable: true });
  await channel.bindQueue(MAIN_QUEUE, MAIN_EXCHANGE, ROUTING_KEY);
  await channel.assertQueue(RETRY_QUEUE, { durable: true, messageTtl: retryDelayMs, deadLetterExchange: MAIN_EXCHANGE, deadLetterRoutingKey: ROUTING_KEY });
  await channel.bindQueue(RETRY_QUEUE, RETRY_EXCHANGE, ROUTING_KEY);
  await channel.assertQueue(DEAD_QUEUE, { durable: true });
  await channel.bindQueue(DEAD_QUEUE, DEAD_EXCHANGE, ROUTING_KEY);
}

async function scoreRun(prisma: PrismaClient, runId: string, workerId: string) {
  const run = await prisma.scoringRun.findUniqueOrThrow({ where: { id: runId }, include: { keyVersion: true, previousRun: { include: { keyVersion: true } } } });
  const manifest = (run.keyManifest ?? {}) as Record<string, string>;
  const priorManifest = (run.previousRun?.keyManifest ?? {}) as Record<string, string>;
  const keyIds = [...new Set([run.keyVersionId, ...Object.values(manifest), ...Object.values(priorManifest), ...(run.previousRun ? [run.previousRun.keyVersionId] : [])])];
  const keys = new Map((await prisma.answerKeyVersion.findMany({ where: { id: { in: keyIds } } })).map(key => [key.id, key]));
  while (true) {
    const cursor = (await prisma.scoringRun.findUniqueOrThrow({ where: { id: runId }, select: { lastApplicationId: true, workerId: true, status: true } }));
    if (cursor.workerId !== workerId || !["PROCESSING", "FINALIZING"].includes(cursor.status)) throw new Error("Scoring run lease was lost.");
    const sheets = await prisma.answerSheet.findMany({
      where: { examCode: run.examCode, status: { in: ["INGESTED", "ACCEPTED"] }, ...(cursor.lastApplicationId ? { applicationId: { gt: cursor.lastApplicationId } } : {}) },
      orderBy: { applicationId: "asc" }, take: BATCH_SIZE,
      include: { applicant: { select: { dateOfBirth: true } }, upload: { select: { responses: true } }, scores: { where: { scoringRunId: run.previousRunId ?? "00000000-0000-0000-0000-000000000000" }, take: 1 }, },
    });
    if (!sheets.length) break;
    const assignments = await prisma.seatAssignment.findMany({ where: { examCode: run.examCode, applicationId: { in: sheets.map((sheet) => sheet.applicationId) } }, include: { centreShift: { select: { shiftId: true } } } });
    const shiftByApplication = new Map(assignments.map((assignment) => [assignment.applicationId, assignment.centreShift.shiftId]));
    const previous = run.previousRunId ? await prisma.scoreResult.findMany({ where: { scoringRunId: run.previousRunId, applicationId: { in: sheets.map((sheet) => sheet.applicationId) } } }) : [];
    const previousByApplication = new Map(previous.map((score) => [score.applicationId, score]));
    const rows = sheets.map((sheet) => {
      const rawAnswers = sheet.responses ?? sheet.upload.responses;
      if (!Array.isArray(rawAnswers) || rawAnswers.length !== 150 || rawAnswers.some((answer) => answer !== null && typeof answer !== "string")) throw new Error(`Answer sheet ${sheet.applicationId} needs exactly 150 string or blank answers.`);
      const answers = rawAnswers as (string | null)[];
      const shiftId = shiftByApplication.get(sheet.applicationId);
      if (!shiftId) throw new Error(`Seat assignment is missing for ${sheet.applicationId}.`);
      const keyId = manifest[shiftId] ?? (Object.keys(manifest).length ? undefined : run.keyVersionId);
      const key = keyId ? keys.get(keyId) : undefined;
      if (!key) throw new Error(`Run has no pinned key for shift ${shiftId}.`);
      const questions = key.questions as unknown as QuestionKey[];
      const keyChanges = key.changes as unknown as KeyQuestionChange[];
      const raw = calculateRawScore(answers, questions);
      const old = previousByApplication.get(sheet.applicationId);
      const previousQuestions = old ? keys.get(old.keyVersionId)?.questions as unknown as QuestionKey[] | undefined : undefined;
      const questionChanges = previousQuestions && old ? compareKeyAwards(answers, previousQuestions, questions, keyChanges) : [];
      return { sheet, answers, shiftId, keyId: key.id, raw, old, questionChanges };
    });
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ScoringRun" WHERE id=${run.id}::uuid FOR UPDATE`;
      const owner = await tx.scoringRun.findUniqueOrThrow({ where: { id: run.id } });
      if (owner.workerId !== workerId || !owner.leaseExpiresAt || owner.leaseExpiresAt < new Date()) throw new Error("Scoring lease lost before batch commit.");
      await tx.scoreResult.createMany({ data: rows.map(({ sheet, shiftId, keyId, raw, old, questionChanges }) => ({
        scoringRunId: run.id, applicationId: sheet.applicationId, answerSheetId: sheet.id, keyVersionId: keyId, examCode: run.examCode, shiftId, dateOfBirth: sheet.applicant.dateOfBirth,
        rawMarks: raw.rawMarks, correctCount: raw.correctCount, wrongCount: raw.wrongCount, blankCount: raw.blankCount, droppedCount: raw.droppedCount,
        priorRawMarks: old?.rawMarks ?? null, priorNormalizedMarks: old?.normalizedMarks ?? null, priorMeritRank: old?.meritRank ?? null,
        rawChange: old ? raw.rawMarks - Number(old.rawMarks) : null, questionChanges: questionChanges as unknown as Prisma.InputJsonValue,
      })), skipDuplicates: true });
      await tx.scoringRun.update({ where: { id: run.id }, data: { lastApplicationId: sheets.at(-1)!.applicationId, processedSheets: { increment: rows.length }, leaseExpiresAt: new Date(Date.now() + 60_000) } });
    }, { timeout: 60_000, maxWait: 10_000 });
  }
  await prisma.scoringRun.updateMany({ where: { id: runId, workerId }, data: { status: "FINALIZING", leaseExpiresAt: new Date(Date.now() + 60_000) } });
  await finalize(prisma, runId, workerId, run.keyVersion.version);
}

async function finalize(prisma: PrismaClient, runId: string, workerId: string, keyVersion: number) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ScoringRun" WHERE id=${runId}::uuid FOR UPDATE`;
    const owner = await tx.scoringRun.findUniqueOrThrow({ where: { id: runId } });
    if (owner.workerId !== workerId || owner.status !== "FINALIZING") throw new Error("Scoring lease lost before finalization.");
    if (owner.normalizationVersion !== "zscore-population-v1") throw new Error("Unsupported normalization version.");
    const count = await tx.scoreResult.count({ where: { scoringRunId: runId } });
    if (count !== owner.totalSheets || owner.processedSheets !== owner.totalSheets) throw new Error("Scoring cohort changed or is incomplete; create a new run.");
    await tx.$executeRaw`WITH cohort AS (
      SELECT AVG("rawMarks") AS mean, STDDEV_POP("rawMarks") AS sd, count(*) AS n FROM "ScoreResult" WHERE "scoringRunId"=${runId}::uuid
    ), shifts AS (
      SELECT "shiftId", AVG("rawMarks") AS mean, STDDEV_POP("rawMarks") AS sd, count(*) AS n FROM "ScoreResult" WHERE "scoringRunId"=${runId}::uuid GROUP BY "shiftId"
    ) UPDATE "ScoringRun" SET normalization=jsonb_build_object('version','zscore-population-v1','roundingDigits',2,'zeroVariancePolicy','overall-mean','overall',(SELECT to_jsonb(cohort) FROM cohort),'shifts',(SELECT jsonb_object_agg("shiftId",jsonb_build_object('mean',mean,'sd',sd,'n',n)) FROM shifts)) WHERE id=${runId}::uuid`;
    await tx.$executeRaw`WITH cohort AS (
        SELECT (normalization->'overall'->>'mean')::numeric AS mean, (normalization->'overall'->>'sd')::numeric AS sd FROM "ScoringRun" WHERE id=${runId}::uuid
      ), shifts AS (
        SELECT s.key AS "shiftId", (s.value->>'mean')::numeric AS mean, (s.value->>'sd')::numeric AS sd FROM "ScoringRun" r, jsonb_each(r.normalization->'shifts') s WHERE r.id=${runId}::uuid
      ), normalized AS (
        SELECT s."id", c.mean AS overall_mean, c.sd AS overall_sd, h.mean AS shift_mean, h.sd AS shift_sd,
          CASE WHEN COALESCE(h.sd,0)=0 OR COALESCE(c.sd,0)=0 THEN ROUND(c.mean,2)
          ELSE ROUND(((s."rawMarks"-h.mean)/h.sd)*c.sd+c.mean,2) END AS value
        FROM "ScoreResult" s CROSS JOIN cohort c JOIN shifts h ON h."shiftId"=s."shiftId" WHERE s."scoringRunId"=${runId}::uuid
      ), ranked AS (
        SELECT n."id", n.overall_mean,n.overall_sd,n.shift_mean,n.shift_sd,n.value,
          ROW_NUMBER() OVER(ORDER BY n.value DESC,s."wrongCount" ASC,s."dateOfBirth" ASC NULLS LAST,s."applicationId" ASC)::int AS rank
        FROM normalized n JOIN "ScoreResult" s ON s."id"=n."id"
      ) UPDATE "ScoreResult" s SET "overallMean"=r.overall_mean,"overallStdDev"=r.overall_sd,"shiftMean"=r.shift_mean,"shiftStdDev"=r.shift_sd,
        "normalizedMarks"=r.value,"meritRank"=r.rank,
        "normalizedChange"=CASE WHEN s."priorNormalizedMarks" IS NULL THEN NULL ELSE r.value-s."priorNormalizedMarks" END
      FROM ranked r WHERE s."id"=r."id"`;
    await tx.$executeRaw`UPDATE "ScoreResult" s SET "markChangeExplanation" = CASE
      WHEN s."priorRawMarks" IS NULL THEN 'Initial score under answer key version ' || (SELECT version FROM "AnswerKeyVersion" k WHERE k.id=s."keyVersionId") || '.'
      WHEN s."rawChange" <> 0 OR jsonb_array_length(s."questionChanges") > 0 THEN 'Answer key v' || (SELECT version FROM "AnswerKeyVersion" k WHERE k.id=s."keyVersionId") || ' changed raw marks from ' || s."priorRawMarks" || ' to ' || s."rawMarks" || ' (' || CASE WHEN s."rawChange">0 THEN '+' ELSE '' END || s."rawChange" || '). Normalized marks changed from ' || s."priorNormalizedMarks" || ' to ' || s."normalizedMarks" || '; merit rank changed from ' || s."priorMeritRank" || ' to ' || s."meritRank" || '. Changed questions: ' || COALESCE((SELECT string_agg('Q' || (q->>'questionNumber') || ': ' || (q->>'reason'), '; ') FROM jsonb_array_elements(s."questionChanges") q), 'none')
      WHEN s."normalizedChange" <> 0 THEN 'Raw marks are unchanged. Normalized marks changed because the cohort and shift statistics were recomputed for key version ' || (SELECT version FROM "AnswerKeyVersion" k WHERE k.id=s."keyVersionId") || '.'
      WHEN s."priorMeritRank" <> s."meritRank" THEN 'Marks are unchanged; merit rank changed from ' || s."priorMeritRank" || ' to ' || s."meritRank" || ' because other candidates changed.'
      ELSE 'Answer key version ' || (SELECT version FROM "AnswerKeyVersion" k WHERE k.id=s."keyVersionId") || ' was applied; raw marks, normalized marks, and merit rank are unchanged.' END
      WHERE s."scoringRunId"=${runId}::uuid`;
    await tx.scoringRun.updateMany({ where: { id: runId, workerId, status: "FINALIZING" }, data: { status: "COMPLETED", completedAt: new Date(), workerId: null, leaseExpiresAt: null, lastError: null } });
  }, { timeout: 1_200_000, maxWait: 30_000 });
}
