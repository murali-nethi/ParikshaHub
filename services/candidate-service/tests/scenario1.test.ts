import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";

const server = createServer(app);
let baseUrl = "";
let token = "";
let candidateId = "";
let applicationId = "";
let paymentId = "";
let email = "";

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (paymentId) {
    await prisma.paymentCallbackReceipt.deleteMany({ where: { paymentId } });
    await prisma.gatewayCharge.deleteMany({ where: { paymentId } });
    await prisma.payment.deleteMany({ where: { id: paymentId } });
  }
  if (applicationId) {
    await prisma.outboxEvent.deleteMany({ where: { aggregateId: applicationId } });
    await prisma.applicationPreference.deleteMany({ where: { applicationId } });
    await prisma.application.deleteMany({ where: { id: applicationId } });
  }
  if (candidateId) await prisma.candidate.deleteMany({ where: { id: candidateId } });
  server.close();
  await once(server, "close");
  await prisma.$disconnect();
});

async function request(path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, data: await response.json() as Record<string, any> };
}

test("Scenario 1: timeout then duplicate one-hour-late success callback charges once", async () => {
  email = `scenario1-${crypto.randomUUID()}@example.test`;
  const registered = await request("/auth/register", "POST", { name: "Scenario Candidate", email, password: "test-password-123", dateOfBirth: "1988-04-12" });
  assert.equal(registered.response.status, 201);
  token = registered.data.token;
  candidateId = registered.data.candidate.id;

  const rolledBackApplicationId = crypto.randomUUID();
  await assert.rejects(prisma.$transaction(async (tx) => {
    const rolledBack = await tx.application.create({ data: {
      id: rolledBackApplicationId,
      candidateId,
      examId: "SRE-2026",
      preferences: { create: ["D01", "D02", "D03"].map((districtId, index) => ({ districtId, rank: index + 1 })) },
      payment: { create: { amountPaise: 50_000, idempotencyKey: `rollback:${rolledBackApplicationId}` } },
    } });
    await tx.outboxEvent.create({ data: { aggregateType: "Application", aggregateId: rolledBack.id, eventType: "x".repeat(101), payload: { applicationId: rolledBack.id } } });
  }));
  assert.equal(await prisma.application.count({ where: { id: rolledBackApplicationId } }), 0, "a failed outbox write rolls back the application");
  assert.equal(await prisma.payment.count({ where: { applicationId: rolledBackApplicationId } }), 0, "a failed outbox write rolls back the payment");
  assert.equal(await prisma.outboxEvent.count({ where: { aggregateId: rolledBackApplicationId } }), 0);

  const login = await request("/auth/login", "POST", { email, password: "test-password-123" });
  assert.equal(login.response.status, 200);
  assert.equal(login.data.candidate.id, candidateId);

  const invalidPreferences = await request("/applications", "POST", { districtIds: ["D01", "D01", "D02"] });
  assert.equal(invalidPreferences.response.status, 400);

  const applied = await request("/applications", "POST", { districtIds: ["D01", "D02", "D03"], needsGroundFloor: true, needsScribe: true });
  assert.equal(applied.response.status, 201);
  applicationId = applied.data.application.id;
  paymentId = applied.data.application.payment.id;
  assert.equal(applied.data.application.payment.amountPaise, 50_000);
  assert.equal(applied.data.application.preferences.length, 3);
  assert.equal(applied.data.application.needsGroundFloor, true);
  assert.equal(applied.data.application.needsScribe, true);

  // A duplicate application fails inside the application/payment/outbox transaction.
  // The first application remains the only committed set of rows.
  const duplicateApplication = await request("/applications", "POST", { districtIds: ["D01", "D02", "D03"], needsGroundFloor: true, needsScribe: true });
  assert.equal(duplicateApplication.response.status, 409);
  assert.equal(await prisma.application.count({ where: { candidateId } }), 1);
  assert.equal(await prisma.payment.count({ where: { applicationId } }), 1);
  assert.equal(await prisma.outboxEvent.count({ where: { aggregateType: "Application", aggregateId: applicationId, eventType: "ApplicationSubmitted" } }), 1);

  const checkout = await request(`/simulator/payments/${paymentId}/checkout`, "POST", { timeout: true });
  assert.equal(checkout.response.status, 504);
  assert.equal(checkout.data.result, "TIMEOUT");

  const callbackEventId = `scenario1-${crypto.randomUUID()}`;
  const racingCallbacks = await Promise.all(Array.from({ length: 12 }, () => request(`/simulator/payments/${paymentId}/callback`, "POST", { providerEventId: callbackEventId, delaySeconds: 3600 })));
  assert.ok(racingCallbacks.every(result => result.response.status === 200 && result.data.status === "PAID"), "Every concurrent callback sees committed PAID status");
  assert.equal(racingCallbacks.filter(result => !result.data.duplicate).length, 1);
  const lateCallback = racingCallbacks.find(result => !result.data.duplicate)!;
  assert.equal(lateCallback.response.status, 200);
  assert.equal(lateCallback.data.status, "PAID");
  assert.equal(lateCallback.data.duplicate, false);

  const duplicateCallback = await request(`/simulator/payments/${paymentId}/callback`, "POST", { providerEventId: callbackEventId });
  assert.equal(duplicateCallback.response.status, 200);
  assert.equal(duplicateCallback.data.duplicate, true);

  const disagreeingQuery = await request(`/simulator/payments/${paymentId}/status-query`, "POST", { gatewayStatus: "FAILED" });
  assert.equal(disagreeingQuery.data.status, "PAID");
  assert.equal(disagreeingQuery.data.ignoredAsAlreadyPaid, true);

  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { gatewayCharge: true, callbackReceipts: true } });
  assert.equal(payment.status, "PAID");
  assert.equal(payment.gatewayCharge?.amountPaise, 50_000);
  assert.equal(payment.callbackReceipts.length, 1);
  const repeated = await request(`/simulator/payments/${paymentId}/checkout`, "POST", { timeout: false });
  assert.equal(repeated.response.status, 200);
  const reorder = await Promise.all([
    request(`/simulator/payments/${paymentId}/status-query`, "POST", { gatewayStatus: "PENDING" }),
    request(`/simulator/payments/${paymentId}/callback`, "POST", { providerEventId: `fresh-${crypto.randomUUID()}`, delaySeconds: 7200 }),
    request(`/simulator/payments/${paymentId}/status-query`, "POST", { gatewayStatus: "FAILED" }),
  ]);
  assert.ok(reorder.every(result => result.response.status === 200 && result.data.status === "PAID"));
  assert.equal(await prisma.gatewayCharge.count({ where: { paymentId } }), 1);
  assert.equal(await prisma.outboxEvent.count({ where: { aggregateType: "Payment", aggregateId: paymentId, eventType: "PaymentConfirmed" } }), 1);
});

