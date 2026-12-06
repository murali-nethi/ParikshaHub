import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import amqp, { type ConfirmChannel, type ConsumeMessage, type Connection } from "amqplib";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";

const MAIN_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "documents.jobs";
const MAIN_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "documents.admit-cards";
const RETRY_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "documents.retry";
const RETRY_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "documents.admit-cards.retry";
const DEAD_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "documents.dead";
const DEAD_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "documents.admit-cards.dead";
const ROUTING_KEY = "admit-card";

type WorkerOptions = {
  rabbitUrl?: string;
  examServiceUrl?: string;
  operatorKey?: string;
  workerId?: string;
  s3?: S3Client;
  minioBucket?: string;
  crashAfterCards?: number;
  retryDelayMs?: number;
  prefetch?: number;
  onCardGenerated?: (applicationId: string) => Promise<void>;
  onCardUploaded?: (applicationId: string) => Promise<void>;
};
type JobMessage = { jobId: string };
type CardData = {
  status: string;
  examCode: string;
  cardVersion: number;
  applicant: { applicationId: string; fullName: string; photoObjectKey?: string | null; needsGroundFloor: boolean; needsScribe: boolean };
  assignment: { seatNumber: number; centreCode: string; centreName: string; districtId: string; dayNumber: number; shiftNumber: number };
  qrToken: string;
};

export async function startDocumentsWorker(options: WorkerOptions = {}) {
  const rabbitUrl = options.rabbitUrl ?? process.env.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672";
  const examServiceUrl = (options.examServiceUrl ?? process.env.EXAM_SERVICE_URL ?? "http://localhost:4102").replace(/\/$/, "");
  const operatorKey = options.operatorKey ?? process.env.EXAM_OPERATOR_KEY ?? "";
  const workerId = options.workerId ?? `${os.hostname()}-${process.pid}-${randomUUID()}`;
  const bucket = options.minioBucket ?? process.env.MINIO_BUCKET ?? "parikshahub";
  const endpointHost = process.env.MINIO_ENDPOINT ?? "http://localhost";
  const s3 = options.s3 ?? new S3Client({
    endpoint: `${endpointHost.startsWith("http") ? endpointHost : `http://${endpointHost}`}:${process.env.MINIO_PORT ?? "9000"}`,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY ?? "pariksha", secretAccessKey: process.env.MINIO_SECRET_KEY ?? "pariksha-local-only" },
  });
  try { await s3.send(new HeadBucketCommand({ Bucket: bucket })); }
  catch { await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch((error) => { if ((error as { name?: string }).name !== "BucketAlreadyOwnedByYou" && (error as { name?: string }).name !== "BucketAlreadyExists") throw error; }); }
  const connection = await amqp.connect(rabbitUrl);
  const channel = await connection.createConfirmChannel();
  await topology(channel, options.retryDelayMs ?? Number(process.env.DOCUMENTS_RETRY_DELAY_MS ?? 5000));
  await channel.prefetch(options.prefetch ?? Number(process.env.DOCUMENTS_PREFETCH ?? 1));

  let stopped = false;
  let dispatcherTimer: NodeJS.Timeout | undefined;
  let resolveCrash!: () => void;
  const simulatedCrash = new Promise<void>((resolve) => { resolveCrash = resolve; });
  let completedThisRun = 0;

  const api = async <T>(path: string, method = "GET", body?: unknown): Promise<{ response: Response; data: T }> => {
    const response = await fetch(`${examServiceUrl}${path}`, { method, headers: { "content-type": "application/json", "x-exam-operator-key": operatorKey }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({})) as T;
    return { response, data };
  };

  const publish = (exchange: string, key: string, content: unknown, headers: Record<string, unknown> = {}) => new Promise<void>((resolve, reject) => {
    channel.publish(exchange, key, Buffer.from(JSON.stringify(content)), { persistent: true, contentType: "application/json", headers }, (error) => error ? reject(error) : resolve());
  });

  const dispatchPending = async () => {
    if (stopped) return;
    try {
      const { response, data } = await api<{ jobs: { id: string }[] }>("/internal/admit-card/jobs/pending?limit=100");
      if (!response.ok || !data.jobs?.length) return;
      for (const job of data.jobs) {
        await publish(MAIN_EXCHANGE, ROUTING_KEY, { jobId: job.id });
        await channel.waitForConfirms();
        await api(`/internal/admit-card/jobs/${job.id}/published`, "POST", {});
      }
    } catch (error) { console.error("Admit-card dispatcher error:", error); }
  };

  const onMessage = async (message: ConsumeMessage | null) => {
    if (!message) return;
    let payload: JobMessage;
    try { payload = JSON.parse(message.content.toString("utf8")) as JobMessage; }
    catch { channel.nack(message, false, false); return; }
    const retryCount = Number(message.properties.headers?.["x-retry-count"] ?? 0);
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const claim = await api<{ status: string; applicationIds?: string[] }>(`/internal/admit-card/jobs/${payload.jobId}/claim`, "POST", { workerId });
      if (claim.response.status === 409) {
        if (["COMPLETED", "FAILED"].includes(claim.data.status)) { channel.ack(message); return; }
        // A live lease is not a failed attempt. Never exhaust retries while waiting for its owner.
        await publish(RETRY_EXCHANGE, ROUTING_KEY, payload, { "x-retry-count": retryCount });
        await channel.waitForConfirms();
        channel.ack(message);
        return;
      }
      if (!claim.response.ok) throw new Error(`Job claim failed (${claim.response.status}).`);
      if (claim.data.status === "COMPLETED") { channel.ack(message); return; }
      heartbeat = setInterval(() => { void api(`/internal/admit-card/jobs/${payload.jobId}/heartbeat`, "POST", { workerId }).catch((e) => console.error("Lease heartbeat failed:", e)); }, 10_000);

      for (const applicationId of claim.data.applicationIds ?? []) {
        const result = await generateOne(payload.jobId, applicationId, workerId, api, s3, bucket, options.onCardUploaded);
        if (result === "generated") completedThisRun += 1;
        if (result === "generated") await options.onCardGenerated?.(applicationId);
        if (options.crashAfterCards && completedThisRun >= options.crashAfterCards) {
          stopped = true;
          await channel.cancel(consumerTag);
          clearInterval(heartbeat);
          resolveCrash();
          channel.nack(message, false, true);
          return;
        }
      }
      const completed = await api(`/internal/admit-card/jobs/${payload.jobId}/complete`, "POST", { workerId });
      if (!completed.response.ok) throw new Error(`Could not complete job (${completed.response.status}).`);
      channel.ack(message);
    } catch (error) {
      console.error(`Admit-card job ${payload.jobId} failed:`, error);
      if (retryCount >= 9) {
        await api(`/internal/admit-card/jobs/${payload.jobId}/fail`, "POST", { workerId, message: String(error).slice(0, 1000) }).catch(() => undefined);
        await publish(DEAD_EXCHANGE, ROUTING_KEY, payload, { "x-retry-count": retryCount + 1, "x-last-error": String(error).slice(0, 500) });
        await channel.waitForConfirms();
        channel.ack(message);
      } else {
        await api(`/internal/admit-card/jobs/${payload.jobId}/fail`, "POST", { workerId, message: String(error).slice(0, 1000) }).catch(() => undefined);
        await publish(RETRY_EXCHANGE, ROUTING_KEY, payload, { "x-retry-count": retryCount + 1 });
        await channel.waitForConfirms();
        channel.ack(message);
      }
    } finally { if (heartbeat) clearInterval(heartbeat); }
  };

  const consumer = await channel.consume(MAIN_QUEUE, (message) => { void onMessage(message); }, { noAck: false });
  const consumerTag = consumer.consumerTag;
  await dispatchPending();
  dispatcherTimer = setInterval(() => { void dispatchPending(); }, 2000);

  return {
    workerId,
    simulatedCrash,
    async stop() {
      stopped = true;
      if (dispatcherTimer) clearInterval(dispatcherTimer);
      await channel.cancel(consumerTag).catch(() => undefined);
      await channel.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
      if (!options.s3) s3.destroy();
    },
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

async function generateOne(jobId: string, applicationId: string, workerId: string,
  api: <T>(path: string, method?: string, body?: unknown) => Promise<{ response: Response; data: T }>, s3: S3Client, bucket: string, onUploaded?: (applicationId: string) => Promise<void>): Promise<"ready" | "generated"> {
  const route = `/internal/admit-card/jobs/${jobId}/cards/${applicationId}`;
  const { response, data } = await api<CardData>(`${route}/claim`, "POST", { workerId });
  if (response.status === 409) throw new Error(`Card ${applicationId} is locked by another worker.`);
  if (!response.ok) throw new Error(`Card claim failed (${response.status}).`);
  if (data.status === "READY") return "ready";

  try {
    if (!data.applicant.photoObjectKey) throw new Error("Candidate profile photo is missing.");
    const photo = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: data.applicant.photoObjectKey }));
    if (!photo.Body) throw new Error("Candidate photo object is empty.");
    const photoBytes = Buffer.from(await photo.Body.transformToByteArray());
    const qrCode = await QRCode.toBuffer(`${process.env.PUBLIC_API_URL ?? "http://localhost:4101"}/admit-cards/verify/${data.qrToken}`, { errorCorrectionLevel: "H", margin: 1, width: 180 });
    const pdf = await makePdf(data, photoBytes, qrCode);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const objectKey = `admit-cards/${data.examCode}/${applicationId}/v${data.cardVersion}.pdf`;
    try {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: pdf, ContentType: "application/pdf", IfNoneMatch: "*", Metadata: { sha256, applicationid: applicationId, cardversion: String(data.cardVersion) } }));
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw error;
      const stored = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
      const bytes = await stored.Body!.transformToByteArray();
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Existing card version has different bytes; refusing to overwrite it.");
    }
    await onUploaded?.(applicationId);
    const completed = await api(`${route}/complete`, "POST", { workerId, sha256, objectKey });
    if (!completed.response.ok) throw new Error(`Could not save card status (${completed.response.status}).`);
    return "generated";
  } catch (error) {
    await api(`${route}/fail`, "POST", { workerId, message: String(error).slice(0, 1000) }).catch(() => undefined);
    throw error;
  }
}

function makePdf(data: CardData, photo: Buffer, qr: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Stable metadata makes an upload-before-commit retry reproduce the same immutable artifact.
    const document = new PDFDocument({ size: "A4", margin: 48, info: { Title: "ParikshaHub Admit Card", Author: "ParikshaHub", CreationDate: new Date(0), ModDate: new Date(0) } });
    const chunks: Buffer[] = [];
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.on("error", reject);
    document.on("end", () => resolve(Buffer.concat(chunks)));
    const { applicant, assignment } = data;
    document.fontSize(20).text("PARIKSHAHUB — ADMIT CARD", { align: "center" });
    document.moveDown().fontSize(12).text(`Application ID: ${applicant.applicationId}`);
    document.text(`Candidate: ${applicant.fullName}`);
    document.text(`District: ${assignment.districtId}`);
    document.text(`Examination centre: ${assignment.centreName} (${assignment.centreCode})`);
    document.text(`Examination day: ${assignment.dayNumber} | Shift: ${assignment.shiftNumber}`);
    document.text(`Seat number: ${assignment.seatNumber}`);
    document.text(`Accessibility: ${[applicant.needsGroundFloor && "Ground floor", applicant.needsScribe && "Scribe"].filter(Boolean).join(", ") || "None"}`);
    document.moveDown().fontSize(10).text("Bring this card and valid photo identification to the centre.");
    document.image(photo, 400, 125, { fit: [110, 130], align: "center", valign: "center" });
    document.image(qr, 400, 300, { fit: [130, 130] });
    document.fontSize(9).text("Scan the QR code to verify this admit card.", 390, 438, { width: 150, align: "center" });
    document.end();
  });
}

export type { Connection };
