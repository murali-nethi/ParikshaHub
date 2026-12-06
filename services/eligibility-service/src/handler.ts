import { randomUUID } from "node:crypto";
import { PermanentEventError, type EventHandler, type Snapshot } from "@parikshahub/events";

export const handleEligibilityEvent: EventHandler = async (tx, event) => {
  if (event.eventType === "ApplicantEligible") throw new PermanentEventError("Wrong consumer");
  const id = event.payload.applicationId;
  await tx.query('INSERT INTO "Eligibility" ("applicationId") VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  if (event.eventType === "ApplicationSubmitted") {
    // Immutable submission snapshot: redelivery cannot overwrite a later decision.
    const prior = await tx.query('SELECT snapshot = $2::jsonb AS same FROM "Eligibility" WHERE "applicationId"=$1 AND snapshot IS NOT NULL', [id, JSON.stringify(event.payload)]);
    if (prior.rowCount && !prior.rows[0].same) throw new PermanentEventError("Conflicting application snapshot");
    await tx.query('UPDATE "Eligibility" SET snapshot=$2 WHERE "applicationId"=$1 AND snapshot IS NULL', [id, JSON.stringify(event.payload)]);
  } else {
    const prior = await tx.query('SELECT "paymentId" FROM "Eligibility" WHERE "applicationId"=$1', [id]);
    if (prior.rows[0].paymentId && prior.rows[0].paymentId !== event.payload.paymentId) throw new PermanentEventError("Conflicting payment identity");
    await tx.query('UPDATE "Eligibility" SET "paymentId"=$2,"amountPaise"=$3 WHERE "applicationId"=$1', [id, event.payload.paymentId, event.payload.amountPaise]);
  }
  const ready = await tx.query('UPDATE "Eligibility" SET "eligibleAt"=now() WHERE "applicationId"=$1 AND "eligibleAt" IS NULL AND snapshot IS NOT NULL AND "paymentId" IS NOT NULL AND "amountPaise"=50000 RETURNING snapshot,"paymentId"', [id]);
  if (ready.rowCount) {
    const row = ready.rows[0] as { snapshot: Snapshot; paymentId: string };
    await tx.query('INSERT INTO "OutboxEvent" (id,"aggregateType","aggregateId","eventType",payload) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), "Eligibility", id, "ApplicantEligible", JSON.stringify({ ...row.snapshot, paymentId: row.paymentId, policyVersion: "paid-fee-v1" })]);
  }
};
