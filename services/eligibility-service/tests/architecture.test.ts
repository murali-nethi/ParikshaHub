import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Pool } from "pg";
import amqp from "amqplib";
import { applyEvent, startEventRuntime, type DomainEvent, type Snapshot } from "@parikshahub/events";
import { handleEligibilityEvent } from "../src/handler.js";
import { handleApplicantEligible } from "../../exam-service/src/eligibilityEvents.js";
import { app as candidateApp, closeDatabase } from "../../candidate-service/src/app.js";
import { app as examApp } from "../../exam-service/src/app.js";
import { prisma as examPrisma } from "../../exam-service/src/db.js";

if (!process.env.ARCH_TEST_NAMESPACE?.startsWith("parikshahub_arch_")) throw new Error("Use npm run test:architecture (isolated databases required)");
const candidate = new Pool({ connectionString: process.env.DATABASE_URL });
const eligibility = new Pool({ connectionString: process.env.ELIGIBILITY_DATABASE_URL });
const exam = new Pool({ connectionString: process.env.EXAM_DATABASE_URL });
const namespace = process.env.ARCH_TEST_NAMESPACE;
const runtimes: Awaited<ReturnType<typeof startEventRuntime>>[] = [];
const server = createServer(candidateApp);
const examServer = createServer(examApp);
let url = "";
let examUrl = "";
let broker: Awaited<ReturnType<typeof amqp.connect>>;
let channel: Awaited<ReturnType<typeof broker.createConfirmChannel>>;

function snapshot(): Snapshot { return { applicationId: randomUUID(), candidateId: randomUUID(), examId: "SRE-2026", fullName: "Architecture Fixture", dateOfBirth: "1998-01-02", submittedAt: new Date().toISOString(), districtPreferences: ["D01", "D02", "D03"], needsGroundFloor: true, needsScribe: false, photoObjectKey: null, photoVersion: 0 }; }
function submitted(s: Snapshot): DomainEvent { return { eventId: randomUUID(), schemaVersion: 1, occurredAt: new Date().toISOString(), correlationId: s.applicationId, source: "candidate-service", eventType: "ApplicationSubmitted", payload: s }; }
function paid(s: Snapshot): DomainEvent { return { ...submitted(s), source: "candidate-service", eventType: "PaymentConfirmed", payload: { applicationId: s.applicationId, paymentId: randomUUID(), amountPaise: 50000 } }; }
async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(r => setTimeout(r, 50)); }
  assert.fail(`Timed out: ${label}`);
}
async function send(key: string, body: unknown) {
  await new Promise<void>((resolve, reject) => channel.publish(`${namespace}.events`, key, Buffer.from(JSON.stringify(body)), { persistent: true }, error => error ? reject(error) : resolve()));
}
before(async () => {
  for (const pool of [candidate, exam]) for (const id of ["D01", "D02", "D03"]) await pool.query('INSERT INTO "District" (id,name) VALUES ($1,$1) ON CONFLICT DO NOTHING', [id]);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  examServer.listen(0, "127.0.0.1"); await once(examServer, "listening");
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  examUrl = `http://127.0.0.1:${(examServer.address() as { port: number }).port}`;
  broker = await amqp.connect(process.env.RABBITMQ_URL!); channel = await broker.createConfirmChannel();
});
after(async () => {
  for (const runtime of runtimes.reverse()) await runtime.stop();
  for (const name of ["eligibility", "exam"]) for (const suffix of ["", ".retry", ".dead"]) await channel.deleteQueue(`${namespace}.${name}${suffix}`);
  await channel.deleteExchange(`${namespace}.events`); await channel.close(); await broker.close();
  server.close(); examServer.close();
  await Promise.all([closeDatabase(), examPrisma.$disconnect(), candidate.end(), eligibility.end(), exam.end()]);
});

test("payment before application, concurrent duplicates and one eligibility decision", async () => {
  const s = snapshot(), p = paid(s), a = submitted(s);
  assert.equal(await applyEvent(eligibility, p, handleEligibilityEvent), "applied");
  assert.equal((await eligibility.query('SELECT "eligibleAt" FROM "Eligibility" WHERE "applicationId"=$1', [s.applicationId])).rows[0].eligibleAt, null);
  await Promise.all(Array.from({ length: 8 }, () => applyEvent(eligibility, a, handleEligibilityEvent)));
  await applyEvent(eligibility, { ...p, eventId: randomUUID() }, handleEligibilityEvent);
  assert.equal((await eligibility.query('SELECT count(*)::int AS n FROM "OutboxEvent" WHERE "aggregateId"=$1', [s.applicationId])).rows[0].n, 1);
  await assert.rejects(applyEvent(eligibility, { ...a, schemaVersion: 2 }, handleEligibilityEvent), /Unsupported event/);
  await assert.rejects(applyEvent(eligibility, { ...a, payload: { ...s, fullName: "Conflicting Name" } }, handleEligibilityEvent), /reused/);
});

test("consumer failure rolls back receipt, decision and outbox; replay succeeds", async () => {
  const s = snapshot(), a = submitted(s), p = paid(s);
  await applyEvent(eligibility, a, handleEligibilityEvent);
  await assert.rejects(applyEvent(eligibility, p, async (tx, event) => { await handleEligibilityEvent(tx, event); throw new Error("injected before commit"); }), /injected/);
  assert.equal((await eligibility.query('SELECT count(*)::int AS n FROM "EventInbox" WHERE "eventId"=$1', [p.eventId])).rows[0].n, 0);
  assert.equal((await eligibility.query('SELECT count(*)::int AS n FROM "OutboxEvent" WHERE "aggregateId"=$1', [s.applicationId])).rows[0].n, 0);
  await applyEvent(eligibility, p, handleEligibilityEvent);
  assert.equal((await eligibility.query('SELECT count(*)::int AS n FROM "OutboxEvent" WHERE "aggregateId"=$1', [s.applicationId])).rows[0].n, 1);
});

test("exam transaction rolls back partial applicant when a district is missing", async () => {
  const s = { ...snapshot(), districtPreferences: ["D01", "D02", "MISSING"] };
  const e: DomainEvent = { ...submitted(s), source: "eligibility-service", eventType: "ApplicantEligible", payload: { ...s, policyVersion: "paid-fee-v1", paymentId: randomUUID() } };
  await assert.rejects(applyEvent(exam, e, handleApplicantEligible));
  assert.equal((await exam.query('SELECT count(*)::int AS n FROM "Applicant" WHERE "applicationId"=$1', [s.applicationId])).rows[0].n, 0);
  assert.equal((await exam.query('SELECT count(*)::int AS n FROM "EventInbox" WHERE "eventId"=$1', [e.eventId])).rows[0].n, 0);
  await exam.query('INSERT INTO "District" (id,name) VALUES ($1,$1)', ["MISSING"]);
  await applyEvent(exam, e, handleApplicantEligible);
  assert.equal(await applyEvent(exam, e, handleApplicantEligible), "duplicate");
  assert.equal((await exam.query('SELECT count(*)::int AS n FROM "ApplicantPreference" WHERE "applicantId"=$1', [s.applicationId])).rows[0].n, 3);
});

test("HTTP payment -> durable broker -> eligibility -> exam, including service downtime and replay", async () => {
  let token = "";
  async function request(path: string, body: unknown, expected = 200) {
    const response = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const data = await response.json() as any; assert.equal(response.status, expected, JSON.stringify(data)); return data;
  }
  const registered = await request("/auth/register", { name: "Event Candidate", email: `${randomUUID()}@example.test`, password: "architecture-test-password", dateOfBirth: "1998-01-02" }, 201);
  token = registered.token;
  const { application } = await request("/applications", { districtIds: ["D01", "D02", "D03"], needsGroundFloor: true }, 201);
  const publisher = await startEventRuntime({ pool: candidate, source: "candidate-service", publishTypes: ["ApplicationSubmitted", "PaymentConfirmed"], namespace, pollMs: 50 }); runtimes.push(publisher);
  const handler = await startEventRuntime({ pool: eligibility, source: "eligibility-service", consume: "eligibility", handler: handleEligibilityEvent, publishTypes: ["ApplicantEligible"], namespace, pollMs: 50 }); runtimes.push(handler);
  await until(async () => (await eligibility.query('SELECT count(*)::int AS n FROM "Eligibility" WHERE "applicationId"=$1 AND snapshot IS NOT NULL', [application.id])).rows[0].n === 1, "application received");
  assert.equal((await eligibility.query('SELECT "eligibleAt" FROM "Eligibility" WHERE "applicationId"=$1', [application.id])).rows[0].eligibleAt, null, "unpaid applicant must not be eligible");
  await handler.stop();
  await request(`/simulator/payments/${application.payment.id}/checkout`, { timeout: true }, 504);
  const callback = { providerEventId: randomUUID(), delaySeconds: 3600 };
  await request(`/simulator/payments/${application.payment.id}/callback`, callback);
  await request(`/simulator/payments/${application.payment.id}/callback`, callback);
  await until(async () => (await channel.checkQueue(`${namespace}.eligibility`)).messageCount > 0, "payment retained while eligibility is down");
  await publisher.stop();
  const restarted = await startEventRuntime({ pool: eligibility, source: "eligibility-service", consume: "eligibility", handler: handleEligibilityEvent, publishTypes: ["ApplicantEligible"], namespace, pollMs: 50 }); runtimes.push(restarted);
  const examConsumer = await startEventRuntime({ pool: exam, source: "exam-service", consume: "exam", handler: handleApplicantEligible, namespace, pollMs: 50 }); runtimes.push(examConsumer);
  await until(async () => (await exam.query('SELECT count(*)::int AS n FROM "Applicant" WHERE "applicationId"=$1', [application.id])).rows[0].n === 1, "exam applicant created by events");
  await candidate.query('UPDATE "OutboxEvent" SET "publishedAt"=NULL WHERE payload->>\'applicationId\'=$1', [application.id]);
  const replay = await startEventRuntime({ pool: candidate, source: "candidate-service", publishTypes: ["ApplicationSubmitted", "PaymentConfirmed"], namespace, pollMs: 50 }); runtimes.push(replay);
  await until(async () => (await candidate.query('SELECT count(*)::int AS n FROM "OutboxEvent" WHERE "publishedAt" IS NULL')).rows[0].n === 0, "replayed outbox confirmed");
  assert.equal((await eligibility.query('SELECT count(*)::int AS n FROM "OutboxEvent" WHERE "aggregateId"=$1', [application.id])).rows[0].n, 1);
  assert.equal((await exam.query('SELECT count(*)::int AS n FROM "ApplicantPreference" WHERE "applicantId"=$1', [application.id])).rows[0].n, 3);
  assert.equal((await fetch(examUrl + "/health")).status, 200);
  assert.equal((await fetch(examUrl + "/internal/applicants/batch", { method: "POST", headers: { "content-type": "application/json", "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY! }, body: JSON.stringify({ applicants: [] }) })).status, 403);
  await replay.stop();
});

test("malformed/unsupported events go to dead letter without blocking valid work", async () => {
  await send("ApplicationSubmitted", { schemaVersion: 99 });
  await until(async () => (await channel.checkQueue(`${namespace}.eligibility.dead`)).messageCount === 1, "invalid event dead letter");
  const s = snapshot(); await send("PaymentConfirmed", paid(s)); await send("ApplicationSubmitted", submitted(s));
  await until(async () => (await exam.query('SELECT count(*)::int AS n FROM "Applicant" WHERE "applicationId"=$1', [s.applicationId])).rows[0].n === 1, "valid event after poison event");
});

test("transient exam failure retries after dependency becomes available", async () => {
  const s = { ...snapshot(), districtPreferences: ["D01", "D02", "LATER"] };
  const e: DomainEvent = { ...submitted(s), source: "eligibility-service", eventType: "ApplicantEligible", payload: { ...s, policyVersion: "paid-fee-v1", paymentId: randomUUID() } };
  await send("ApplicantEligible", e);
  await until(async () => (await channel.checkQueue(`${namespace}.exam.retry`)).messageCount > 0, "transient failure delayed retry");
  await exam.query('INSERT INTO "District" (id,name) VALUES ($1,$1)', ["LATER"]);
  await until(async () => (await exam.query('SELECT count(*)::int AS n FROM "Applicant" WHERE "applicationId"=$1', [s.applicationId])).rows[0].n === 1, "retry succeeds");
});

test("broker unavailable leaves outbox pending; reconnect publishes it", async () => {
  const s = snapshot(), id = randomUUID();
  await candidate.query('INSERT INTO "OutboxEvent" (id,"aggregateType","aggregateId","eventType",payload) VALUES ($1,$2,$3,$4,$5)', [id, "Application", s.applicationId, "ApplicationSubmitted", JSON.stringify(s)]);
  const options = { pool: candidate, source: "candidate-service" as const, publishTypes: ["ApplicationSubmitted" as const], namespace, pollMs: 50, rabbitUrl: "amqp://127.0.0.1:1" };
  const runtime = await startEventRuntime(options); runtimes.push(runtime);
  assert.equal(runtime.status.connected, false);
  assert.equal((await candidate.query('SELECT "publishedAt" FROM "OutboxEvent" WHERE id=$1', [id])).rows[0].publishedAt, null);
  options.rabbitUrl = process.env.RABBITMQ_URL!;
  await until(async () => (await candidate.query('SELECT "publishedAt" FROM "OutboxEvent" WHERE id=$1', [id])).rows[0].publishedAt !== null, "reconnect confirms pending event");
  assert.equal(runtime.status.connected, true);
  await runtime.stop();
});

test("exhausted transient retries retain the original event in the dead-letter queue", async () => {
  const s = { ...snapshot(), districtPreferences: ["D01", "D02", "NEVER"] };
  const e: DomainEvent = { ...submitted(s), source: "eligibility-service", eventType: "ApplicantEligible", payload: { ...s, policyVersion: "paid-fee-v1", paymentId: randomUUID() } };
  await send("ApplicantEligible", e);
  await until(async () => (await channel.checkQueue(`${namespace}.exam.dead`)).messageCount === 1, "retry budget dead letter");
  const dead = await channel.get(`${namespace}.exam.dead`, { noAck: true });
  assert.ok(dead); assert.equal(JSON.parse(dead.content.toString()).eventId, e.eventId);
  assert.equal(dead.properties.headers?.attempts, 8);
  assert.equal((await exam.query('SELECT count(*)::int AS n FROM "EventInbox" WHERE "eventId"=$1', [e.eventId])).rows[0].n, 0);
  assert.equal((await exam.query('SELECT count(*)::int AS n FROM "Applicant" WHERE "applicationId"=$1', [s.applicationId])).rows[0].n, 0);
});
