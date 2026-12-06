import { createHash, randomUUID } from "node:crypto";
import amqp, { type ConfirmChannel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { type Pool, type PoolClient } from "pg";
import { z } from "zod";

export const applicantSnapshot = z.object({
  applicationId: z.uuid(), candidateId: z.uuid(), examId: z.string().min(1).max(40),
  fullName: z.string().min(2).max(120), dateOfBirth: z.iso.date().nullable(),
  submittedAt: z.iso.datetime(), districtPreferences: z.array(z.string().min(1).max(12)).length(3).refine(v => new Set(v).size === 3),
  needsGroundFloor: z.boolean(), needsScribe: z.boolean(),
  photoObjectKey: z.string().max(500).nullable(), photoVersion: z.number().int().nonnegative(),
});
const base = { eventId: z.uuid(), schemaVersion: z.literal(1), occurredAt: z.iso.datetime(), correlationId: z.uuid() };
export const eventSchema = z.discriminatedUnion("eventType", [
  z.object({ ...base, source: z.literal("candidate-service"), eventType: z.literal("ApplicationSubmitted"), payload: applicantSnapshot }),
  z.object({ ...base, source: z.literal("candidate-service"), eventType: z.literal("PaymentConfirmed"), payload: z.object({ paymentId: z.uuid(), applicationId: z.uuid(), amountPaise: z.literal(50000) }) }),
  z.object({ ...base, source: z.literal("eligibility-service"), eventType: z.literal("ApplicantEligible"), payload: applicantSnapshot.extend({ policyVersion: z.literal("paid-fee-v1"), paymentId: z.uuid() }) }),
]);
export type DomainEvent = z.infer<typeof eventSchema>;
export type Snapshot = z.infer<typeof applicantSnapshot>;
export class PermanentEventError extends Error {}
export type EventHandler = (tx: PoolClient, event: DomainEvent) => Promise<void>;

// Inbox receipt and domain effects commit together. An ACK lost after COMMIT is safe to replay.
export async function applyEvent(pool: Pool, input: unknown, handler: EventHandler) {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) throw new PermanentEventError("Unsupported event contract");
  const event = parsed.data;
  if (event.correlationId !== event.payload.applicationId) throw new PermanentEventError("Invalid correlation ID");
  const hash = createHash("sha256").update(JSON.stringify(event)).digest("hex");
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [event.payload.applicationId]);
    const inserted = await tx.query('INSERT INTO "EventInbox" ("eventId", "payloadHash", "eventType", "correlationId") VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING "eventId"', [event.eventId, hash, event.eventType, event.correlationId]);
    if (!inserted.rowCount) {
      const prior = await tx.query('SELECT "payloadHash" FROM "EventInbox" WHERE "eventId"=$1', [event.eventId]);
      if (prior.rows[0].payloadHash !== hash) throw new PermanentEventError("Event ID reused with different content");
      await tx.query("COMMIT");
      return "duplicate" as const;
    }
    await handler(tx, event);
    await tx.query("COMMIT");
    return "applied" as const;
  } catch (error) { await tx.query("ROLLBACK"); throw error; }
  finally { tx.release(); }
}

type Options = {
  pool: Pool; source: "candidate-service" | "eligibility-service" | "exam-service";
  publishTypes?: DomainEvent["eventType"][]; consume?: "eligibility" | "exam"; handler?: EventHandler;
  rabbitUrl?: string; namespace?: string; pollMs?: number; autoDispatch?: boolean;
};

// Each runtime receives only its owner's pool. It never reads another service's database.
export async function startEventRuntime(options: Options) {
  const namespace = options.namespace ?? "parikshahub.domain.v1";
  const exchange = `${namespace}.events`;
  let connection: ChannelModel | undefined;
  let channel: ConfirmChannel | undefined;
  let stopped = false;
  let busy = false;
  const inFlight = new Set<Promise<void>>();
  const status = { connected: false, lastError: null as string | null };

  async function topology(ch: ConfirmChannel) {
    await ch.assertExchange(exchange, "direct", { durable: true });
    for (const [name, types] of [["eligibility", ["ApplicationSubmitted", "PaymentConfirmed"]], ["exam", ["ApplicantEligible"]]] as const) {
      const queue = `${namespace}.${name}`;
      await ch.assertQueue(queue, { durable: true });
      for (const type of types) await ch.bindQueue(queue, exchange, type);
      await ch.assertQueue(`${queue}.retry`, { durable: true, messageTtl: 1000, deadLetterExchange: "", deadLetterRoutingKey: queue });
      await ch.assertQueue(`${queue}.dead`, { durable: true });
    }
  }

  async function send(ch: ConfirmChannel, targetExchange: string, key: string, content: Buffer, headers: Record<string, unknown> = {}) {
    const messageId = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const returned = (msg: ConsumeMessage) => { if (msg.properties.messageId === messageId) reject(new Error("Unroutable event")); };
      const closed = () => reject(new Error("Broker channel closed before confirmation"));
      ch.on("return", returned); ch.once("close", closed);
      ch.publish(targetExchange, key, content, { messageId, persistent: true, mandatory: true, contentType: "application/json", headers }, error => {
        ch.off("return", returned); ch.off("close", closed);
        if (error) reject(error); else resolve();
      });
    });
  }

  async function consume(ch: ConfirmChannel, message: ConsumeMessage | null) {
    if (!message) return;
    const queue = `${namespace}.${options.consume}`;
    try {
      let event: unknown;
      try { event = JSON.parse(message.content.toString()); } catch { throw new PermanentEventError("Invalid JSON"); }
      const result = await applyEvent(options.pool, event, options.handler!);
      if (process.env.EVENT_TRACE === "true") {
        const parsed = event as DomainEvent;
        console.info(JSON.stringify({ service: options.source, eventId: parsed.eventId, correlationId: parsed.correlationId, eventType: parsed.eventType, result }));
      }
      ch.ack(message);
    } catch (error) {
      const attempts = Number(message.properties.headers?.attempts ?? 0) + 1;
      const dead = error instanceof PermanentEventError || attempts >= 8;
      // Confirm replacement before ACK; a crash between these operations can duplicate, never lose, work.
      await send(ch, "", `${queue}.${dead ? "dead" : "retry"}`, message.content, { attempts, reason: dead ? "contract-or-retry-limit" : "transient-failure" });
      ch.ack(message);
    }
  }

  async function connect() {
    const conn = await amqp.connect(options.rabbitUrl ?? process.env.RABBITMQ_URL ?? "amqp://pariksha:pariksha@localhost:5672");
    connection = conn;
    conn.on("error", () => { status.lastError = "Broker connection error"; });
    conn.on("close", () => { if (connection === conn) { connection = undefined; channel = undefined; status.connected = false; } });
    try {
      const ch = await conn.createConfirmChannel();
      ch.on("error", () => { status.lastError = "Broker channel error"; void conn.close().catch(() => undefined); });
      await topology(ch);
      await ch.prefetch(10);
      if (options.consume) {
        if (!options.handler) throw new Error("Consumer handler is required");
        await ch.consume(`${namespace}.${options.consume}`, message => {
          const task = consume(ch, message).catch(() => { try { if (message) ch.nack(message, false, true); } catch { /* connection recovery requeues unacked delivery */ } });
          inFlight.add(task); void task.finally(() => inFlight.delete(task));
        });
      }
      channel = ch; status.connected = true; status.lastError = null;
    } catch (error) { await conn.close().catch(() => undefined); throw error; }
  }

  async function dispatchOnce() {
    if (stopped || busy) return;
    busy = true;
    try {
      if (!channel) await connect();
      if (!options.publishTypes?.length) return;
      const ch = channel!;
      const tx = await options.pool.connect();
      try {
        await tx.query("BEGIN");
        const rows = await tx.query('SELECT * FROM "OutboxEvent" WHERE "publishedAt" IS NULL AND "eventType"=ANY($1::text[]) ORDER BY "createdAt",id LIMIT 50 FOR UPDATE SKIP LOCKED', [options.publishTypes]);
        for (const row of rows.rows) {
          const event = { eventId: row.id, source: options.source, schemaVersion: 1, eventType: row.eventType, occurredAt: new Date(row.createdAt).toISOString(), correlationId: row.payload.applicationId, payload: row.payload };
          await send(ch, exchange, row.eventType, Buffer.from(JSON.stringify(event)));
          await tx.query('UPDATE "OutboxEvent" SET "publishedAt"=now() WHERE id=$1', [row.id]);
        }
        await tx.query("COMMIT");
      } catch (error) { await tx.query("ROLLBACK"); throw error; }
      finally { tx.release(); }
      status.lastError = null;
    } catch (error) { status.lastError = "Event dispatch failed; retry pending"; throw error; }
    finally { busy = false; }
  }

  // API can start while broker is unavailable. Polling reconnects without losing durable outbox rows.
  const tick = () => { if (!stopped) void (options.autoDispatch === false ? (channel ? Promise.resolve() : dispatchOnce()) : dispatchOnce()).catch(() => undefined); };
  await dispatchOnce().catch(() => undefined);
  const timer = setInterval(tick, options.pollMs ?? 1000);
  return {
    status, dispatchOnce,
    async stop() {
      stopped = true; clearInterval(timer);
      while (busy) await new Promise(resolve => setTimeout(resolve, 20));
      await channel?.close().catch(() => undefined);
      await Promise.allSettled([...inFlight]);
      await connection?.close().catch(() => undefined);
    },
  };
}
