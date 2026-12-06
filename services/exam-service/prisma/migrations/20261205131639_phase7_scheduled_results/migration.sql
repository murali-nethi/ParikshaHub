-- CreateEnum
CREATE TYPE "ResultPublicationStatus" AS ENUM ('SCHEDULED', 'PUBLISHED', 'FAILED');

-- CreateTable
CREATE TABLE "ResultPublication" (
    "id" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "scoringRunId" UUID NOT NULL,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "status" "ResultPublicationStatus" NOT NULL DEFAULT 'SCHEDULED',
    "createdBy" VARCHAR(100) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResultPublication_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResultEventOutbox" (
    "id" UUID NOT NULL,
    "publicationId" UUID NOT NULL,
    "eventType" VARCHAR(100) NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "ResultEventOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ResultPublication_scoringRunId_key" ON "ResultPublication"("scoringRunId");

-- CreateIndex
CREATE INDEX "ResultPublication_status_scheduledAt_idx" ON "ResultPublication"("status", "scheduledAt");

-- CreateIndex
CREATE INDEX "ResultEventOutbox_publishedAt_createdAt_idx" ON "ResultEventOutbox"("publishedAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ResultEventOutbox_publicationId_eventType_key" ON "ResultEventOutbox"("publicationId", "eventType");

-- AddForeignKey
ALTER TABLE "ResultPublication" ADD CONSTRAINT "ResultPublication_scoringRunId_fkey" FOREIGN KEY ("scoringRunId") REFERENCES "ScoringRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResultEventOutbox" ADD CONSTRAINT "ResultEventOutbox_publicationId_fkey" FOREIGN KEY ("publicationId") REFERENCES "ResultPublication"("id") ON DELETE CASCADE ON UPDATE CASCADE;
