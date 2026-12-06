-- CreateEnum
CREATE TYPE "ResultProjectionStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'PUBLISHED', 'PROCESSING', 'RETRYING', 'DELIVERED', 'DEAD');

-- CreateEnum
CREATE TYPE "NotificationChannel" AS ENUM ('SMS', 'WHATSAPP');

-- AlterTable
ALTER TABLE "Candidate" ADD COLUMN     "phone" VARCHAR(20);

-- CreateTable
CREATE TABLE "ResultProjection" (
    "id" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "publicationId" UUID NOT NULL,
    "examId" VARCHAR(40) NOT NULL,
    "scoringRunId" UUID NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "status" "ResultProjectionStatus" NOT NULL DEFAULT 'PROCESSING',
    "cursorApplicationId" UUID,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResultProjection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PublishedResult" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "candidateId" UUID NOT NULL,
    "examId" VARCHAR(40) NOT NULL,
    "scoringRunId" UUID NOT NULL,
    "publicationId" UUID NOT NULL,
    "answerKeyVersion" INTEGER NOT NULL,
    "rawMarks" DECIMAL(8,2) NOT NULL,
    "normalizedMarks" DECIMAL(8,2) NOT NULL,
    "meritRank" INTEGER NOT NULL,
    "correctCount" INTEGER NOT NULL,
    "wrongCount" INTEGER NOT NULL,
    "blankCount" INTEGER NOT NULL,
    "droppedCount" INTEGER NOT NULL,
    "priorRawMarks" DECIMAL(8,2),
    "rawChange" DECIMAL(8,2),
    "normalizedChange" DECIMAL(8,2),
    "priorMeritRank" INTEGER,
    "markChangeExplanation" VARCHAR(2000),
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PublishedResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationDelivery" (
    "id" UUID NOT NULL,
    "dedupeKey" VARCHAR(200) NOT NULL,
    "candidateId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "examId" VARCHAR(40) NOT NULL,
    "publicationId" UUID NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "recipient" VARCHAR(254) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workerId" VARCHAR(100),
    "leaseExpiresAt" TIMESTAMP(3),
    "lastError" VARCHAR(1000),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DepartmentDelivery" (
    "id" UUID NOT NULL,
    "dedupeKey" VARCHAR(200) NOT NULL,
    "publicationId" UUID NOT NULL,
    "examId" VARCHAR(40) NOT NULL,
    "cursor" VARCHAR(100) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workerId" VARCHAR(100),
    "leaseExpiresAt" TIMESTAMP(3),
    "lastError" VARCHAR(1000),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DepartmentDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SimulatorReceipt" (
    "id" UUID NOT NULL,
    "idempotencyKey" VARCHAR(200) NOT NULL,
    "provider" VARCHAR(30) NOT NULL,
    "recipient" VARCHAR(254) NOT NULL,
    "payloadHash" CHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SimulatorReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DepartmentReceipt" (
    "id" UUID NOT NULL,
    "idempotencyKey" VARCHAR(200) NOT NULL,
    "examId" VARCHAR(40) NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "payloadHash" CHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DepartmentReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ResultProjection_eventId_key" ON "ResultProjection"("eventId");

-- CreateIndex
CREATE INDEX "ResultProjection_status_updatedAt_idx" ON "ResultProjection"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "PublishedResult_candidateId_examId_meritRank_idx" ON "PublishedResult"("candidateId", "examId", "meritRank");

-- CreateIndex
CREATE UNIQUE INDEX "PublishedResult_applicationId_examId_key" ON "PublishedResult"("applicationId", "examId");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationDelivery_dedupeKey_key" ON "NotificationDelivery"("dedupeKey");

-- CreateIndex
CREATE INDEX "NotificationDelivery_status_nextAttemptAt_createdAt_idx" ON "NotificationDelivery"("status", "nextAttemptAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DepartmentDelivery_dedupeKey_key" ON "DepartmentDelivery"("dedupeKey");

-- CreateIndex
CREATE INDEX "DepartmentDelivery_status_nextAttemptAt_createdAt_idx" ON "DepartmentDelivery"("status", "nextAttemptAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SimulatorReceipt_idempotencyKey_key" ON "SimulatorReceipt"("idempotencyKey");

-- CreateIndex
CREATE INDEX "SimulatorReceipt_provider_acceptedAt_idx" ON "SimulatorReceipt"("provider", "acceptedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DepartmentReceipt_idempotencyKey_key" ON "DepartmentReceipt"("idempotencyKey");

-- CreateIndex
CREATE INDEX "DepartmentReceipt_examId_acceptedAt_idx" ON "DepartmentReceipt"("examId", "acceptedAt");

-- AddForeignKey
ALTER TABLE "PublishedResult" ADD CONSTRAINT "PublishedResult_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PublishedResult" ADD CONSTRAINT "PublishedResult_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationDelivery" ADD CONSTRAINT "NotificationDelivery_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
