CREATE TABLE "Eligibility" (
  "applicationId" UUID PRIMARY KEY, "snapshot" JSONB, "paymentId" UUID UNIQUE,
  "amountPaise" INTEGER CHECK ("amountPaise" = 50000),
  "policyVersion" VARCHAR(40) NOT NULL DEFAULT 'paid-fee-v1', "eligibleAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("eligibleAt" IS NULL OR ("snapshot" IS NOT NULL AND "paymentId" IS NOT NULL AND "amountPaise" = 50000))
);
CREATE TABLE "EventInbox" (
  "eventId" UUID PRIMARY KEY, "payloadHash" CHAR(64) NOT NULL, "eventType" VARCHAR(100) NOT NULL,
  "correlationId" UUID NOT NULL, "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "EventInbox_correlationId_idx" ON "EventInbox"("correlationId");
CREATE TABLE "OutboxEvent" (
  id UUID PRIMARY KEY, "aggregateType" VARCHAR(50) NOT NULL, "aggregateId" VARCHAR(100) NOT NULL,
  "eventType" VARCHAR(100) NOT NULL, payload JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "publishedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "OutboxEvent_aggregateId_eventType_key" ON "OutboxEvent"("aggregateId", "eventType");
CREATE INDEX "OutboxEvent_publishedAt_createdAt_idx" ON "OutboxEvent"("publishedAt", "createdAt");
