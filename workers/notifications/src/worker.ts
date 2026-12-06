import os from "node:os";
import { randomUUID } from "node:crypto";
import amqp, { type ConfirmChannel, type ConsumeMessage } from "amqplib";

const EVENTS_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "results.events";
const EVENTS_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.result-events";
const RETRY_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.retry";
const RETRY_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.retry.wait";
const DEAD_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.dead";
const DEAD_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.dead-letter";
const ROUTING_KEY = "result.published";
const DELIVERY_EXCHANGE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.deliveries";
const DELIVERY_QUEUE = (process.env.WORK_QUEUE_NAMESPACE ? process.env.WORK_QUEUE_NAMESPACE + "." : "") + "notifications.delivery-jobs";
const DELIVERY_KEY = "deliver";

type Options = { rabbitUrl?: string; examServiceUrl?: string; candidateServiceUrl?: string; operatorKey?: string; workerId?: string; retryDelayMs?: number; prefetch?: number; pageSize?: number; pollIntervalMs?: number };
type EventPayload = { publicationId: string; examCode: string; scoringRunId: string; publishedAt: string; totalCount: number };
type Message = { kind: "result"; eventId: string; payload: EventPayload } | { kind: "notification" | "whatsapp" | "sms" | "department"; id: string };

export async function startNotificationsWorker(options: Options = {}) {
  const rabbitUrl = options.rabbitUrl ?? process.env.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672";
  const examUrl = (options.examServiceUrl ?? process.env.EXAM_SERVICE_URL ?? "http://localhost:4102").replace(/\/$/, "");
  const candidateUrl = (options.candidateServiceUrl ?? process.env.CANDIDATE_SERVICE_URL ?? "http://localhost:4101").replace(/\/$/, "");
  const operatorKey = options.operatorKey ?? process.env.EXAM_OPERATOR_KEY ?? "";
  const workerId = options.workerId ?? `${os.hostname()}-${process.pid}-${randomUUID()}`;
  const pageSize = options.pageSize ?? 400;
  const connection = await amqp.connect(rabbitUrl);
  const channel = await connection.createConfirmChannel();
  await topology(channel, options.retryDelayMs ?? Number(process.env.NOTIFICATIONS_RETRY_DELAY_MS ?? 5000));
  await channel.prefetch(options.prefetch ?? 1);
  let stopped = false;
  let dispatching = false;

  const api = async <T>(base: string, path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", "x-exam-operator-key": operatorKey }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({})) as T;
    if (!response.ok) throw Object.assign(new Error((data as { error?: string }).error ?? `${method} ${path} returned ${response.status}`), { status: response.status, data });
    return data;
  };
  const publish = (exchange: string, key: string, body: unknown, headers: Record<string, unknown> = {}) => new Promise<void>((resolve, reject) => {
    channel.publish(exchange, key, Buffer.from(JSON.stringify(body)), { persistent: true, contentType: "application/json", headers }, (error) => error ? reject(error) : resolve());
  });

  const dispatch = async () => {
    if (stopped || dispatching) return;
    dispatching = true;
    try {
      await api(examUrl, "/internal/results/publications/process-due", "POST", { limit: 100 });
      const outbox = await api<{ events: { id: string; payload: EventPayload }[] }>(examUrl, "/internal/results/outbox?limit=100");
      for (const event of outbox.events) {
        await publish(EVENTS_EXCHANGE, ROUTING_KEY, { kind: "result", eventId: event.id, payload: event.payload } satisfies Message);
        await channel.waitForConfirms();
        await api(examUrl, `/internal/results/outbox/${event.id}/ack`, "POST", {});
      }
      const due = await api<{ deliveries: { id: string; kind: string }[] }>(candidateUrl, "/internal/deliveries/due?limit=250");
      for (const delivery of due.deliveries) {
        const kind = zDeliveryKind(delivery.kind);
        await publish(DELIVERY_EXCHANGE, DELIVERY_KEY, { kind, id: delivery.id } satisfies Message);
        await channel.waitForConfirms();
        await api(candidateUrl, `/internal/deliveries/${kind}/${delivery.id}/published`, "POST", {});
      }
    } catch (error) { console.error("Result/notification dispatcher error:", error); }
    finally { dispatching = false; }
  };

  const projectResult = async (eventId: string, payload: EventPayload) => {
    const metadata = await api<{ publication: { revision: number; revisionReason: string } }>(examUrl, `/internal/results/publications/${payload.publicationId}`);
    let projection = (await api<{ projection: Projection }>(candidateUrl, "/internal/results/projections/start", "POST", { eventId, publicationId: payload.publicationId, examId: payload.examCode, scoringRunId: payload.scoringRunId, publishedAt: payload.publishedAt, totalCount: payload.totalCount, revision: metadata.publication.revision, revisionReason: metadata.publication.revisionReason })).projection;
    if (projection.status === "COMPLETED") return;
    while (projection.status !== "COMPLETED") {
      const query = projection.cursorApplicationId ? `?cursor=${projection.cursorApplicationId}&limit=${pageSize}` : `?limit=${pageSize}`;
      const page = await api<ResultPage>(examUrl, `/internal/results/publications/${payload.publicationId}/results${query}`);
      if (page.total !== payload.totalCount) throw new Error(`Published result count changed from ${payload.totalCount} to ${page.total}.`);
      if (!page.entries.length) {
        projection = (await api<{ projection: Projection }>(candidateUrl, `/internal/results/projections/${eventId}/complete`, "POST", {})).projection;
        break;
      }
      const applied = await api<{ projection: Projection }>(candidateUrl, `/internal/results/projections/${eventId}/page`, "POST", { cursorBefore: projection.cursorApplicationId, entries: page.entries });
      projection = applied.projection;
      if (projection.processedCount > projection.totalCount) throw new Error(`Projection ${eventId} processed more rows than expected.`);
    }
  };

  const onMessage = async (message: ConsumeMessage | null) => {
    if (!message) return;
    let payload: Message;
    try { payload = JSON.parse(message.content.toString("utf8")) as Message; if (!payload?.kind) throw new Error("Missing message kind"); }
    catch { channel.nack(message, false, false); return; }
    const retries = Number(message.properties.headers?.["x-retry-count"] ?? 0);
    try {
      if (payload.kind === "result") await projectResult(payload.eventId, payload.payload);
      else await deliver(payload);
      channel.ack(message);
    } catch (error) {
      console.error("Notification job failed:", error);
      if (retries >= 8) {
        await publish(DEAD_EXCHANGE, ROUTING_KEY, payload, { "x-retry-count": retries + 1, "x-last-error": String(error).slice(0, 500) });
      } else {
        await publish(RETRY_EXCHANGE, ROUTING_KEY, payload, { "x-retry-count": retries + 1, "x-last-error": String(error).slice(0, 500) });
      }
      await channel.waitForConfirms(); channel.ack(message);
    }
  };

  async function deliver(message: Exclude<Message, { kind: "result" }>) {
    const kind = message.kind === "sms" || message.kind === "whatsapp" ? message.kind : message.kind;
    let delivery: Delivery;
    try { delivery = (await api<{ delivery: Delivery }>(candidateUrl, `/internal/deliveries/${kind}/${message.id}/claim`, "POST", { workerId })).delivery; }
    catch (error) { if ((error as { status?: number }).status === 409) return; throw error; }
    const route = kind === "department" ? "/internal/simulators/department/results" : `/internal/simulators/${kind}/deliver`;
    const body = kind === "department" ? { dedupeKey: delivery.dedupeKey, examId: delivery.examId, payload: delivery.payload } : { dedupeKey: delivery.dedupeKey, recipient: delivery.recipient, payload: delivery.payload };
    try {
      await api(candidateUrl, route, "POST", body);
      await api(candidateUrl, `/internal/deliveries/${kind}/${message.id}/delivered`, "POST", { workerId });
    } catch (error) {
      const failure = await api<{ status: string }>(candidateUrl, `/internal/deliveries/${kind}/${message.id}/failed`, "POST", { workerId, message: String(error).slice(0, 1000) }).catch(() => ({ status: "RETRYING" }));
      if (failure.status === "DEAD") await publish(DEAD_EXCHANGE, ROUTING_KEY, message, { "x-last-error": String(error).slice(0, 500) });
      // RETRYING is republished by the database dispatcher once its backoff expires.
    }
  }

  await channel.consume(EVENTS_QUEUE, (message) => { void onMessage(message); }, { noAck: false });
  await channel.consume(DELIVERY_QUEUE, (message) => { void onMessage(message); }, { noAck: false });
  await dispatch();
  const timer = setInterval(() => { void dispatch(); }, options.pollIntervalMs ?? Number(process.env.NOTIFICATIONS_POLL_MS ?? 2000));
  return {
    workerId,
    async stop() { stopped = true; clearInterval(timer); await channel.close().catch(() => undefined); await connection.close().catch(() => undefined); },
  };
}

async function topology(channel: ConfirmChannel, retryDelayMs: number) {
  await channel.assertExchange(EVENTS_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(EVENTS_QUEUE, { durable: true });
  await channel.bindQueue(EVENTS_QUEUE, EVENTS_EXCHANGE, ROUTING_KEY);
  await channel.assertExchange(DELIVERY_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(DELIVERY_QUEUE, { durable: true });
  await channel.bindQueue(DELIVERY_QUEUE, DELIVERY_EXCHANGE, DELIVERY_KEY);
  await channel.assertExchange(RETRY_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(RETRY_QUEUE, { durable: true, messageTtl: retryDelayMs, deadLetterExchange: EVENTS_EXCHANGE, deadLetterRoutingKey: ROUTING_KEY });
  await channel.bindQueue(RETRY_QUEUE, RETRY_EXCHANGE, ROUTING_KEY);
  await channel.assertExchange(DEAD_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(DEAD_QUEUE, { durable: true });
  await channel.bindQueue(DEAD_QUEUE, DEAD_EXCHANGE, ROUTING_KEY);
}

type Projection = { status: string; cursorApplicationId: string | null; processedCount: number; totalCount: number };
type ResultPage = { total: number; entries: Record<string, unknown>[] };
type Delivery = { dedupeKey: string; examId: string; recipient?: string; payload: Record<string, unknown> };

function zDeliveryKind(kind: string): "sms" | "whatsapp" | "department" {
  if (kind === "sms" || kind === "whatsapp" || kind === "department") return kind;
  throw new Error(`Unsupported delivery kind: ${kind}`);
}
