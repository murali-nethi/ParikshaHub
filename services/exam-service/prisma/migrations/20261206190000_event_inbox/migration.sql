CREATE TABLE "EventInbox" (
  "eventId" UUID PRIMARY KEY, "payloadHash" CHAR(64) NOT NULL, "eventType" VARCHAR(100) NOT NULL,
  "correlationId" UUID NOT NULL, "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "EventInbox_correlationId_idx" ON "EventInbox"("correlationId");
