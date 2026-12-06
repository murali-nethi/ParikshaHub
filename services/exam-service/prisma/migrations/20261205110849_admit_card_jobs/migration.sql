/*
  Warnings:

  - Added the required column `candidateId` to the `Applicant` table without a default value. This is not possible if the table is not empty.
  - Added the required column `fullName` to the `Applicant` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "AdmitCardStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'INVALID');

-- CreateEnum
CREATE TYPE "AdmitCardJobStatus" AS ENUM ('PENDING', 'PUBLISHED', 'PROCESSING', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "Applicant" ADD COLUMN     "candidateId" UUID NOT NULL,
ADD COLUMN     "fullName" VARCHAR(120) NOT NULL,
ADD COLUMN     "photoObjectKey" VARCHAR(500),
ADD COLUMN     "photoVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "AdmitCard" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "cardVersion" INTEGER NOT NULL DEFAULT 1,
    "photoVersion" INTEGER NOT NULL DEFAULT 0,
    "status" "AdmitCardStatus" NOT NULL DEFAULT 'PENDING',
    "objectKey" VARCHAR(500),
    "sha256" CHAR(64),
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "workerId" VARCHAR(100),
    "leaseExpiresAt" TIMESTAMP(3),
    "lastError" VARCHAR(1000),
    "generatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmitCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdmitCardGenerationRun" (
    "id" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "status" "AdmitCardJobStatus" NOT NULL DEFAULT 'PENDING',
    "totalCards" INTEGER NOT NULL,
    "totalJobs" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "AdmitCardGenerationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdmitCardBatchJob" (
    "id" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "applicationIds" UUID[],
    "status" "AdmitCardJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "workerId" VARCHAR(100),
    "leaseExpiresAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "lastError" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmitCardBatchJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCard_applicationId_key" ON "AdmitCard"("applicationId");

-- CreateIndex
CREATE INDEX "AdmitCard_examCode_status_createdAt_idx" ON "AdmitCard"("examCode", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AdmitCardGenerationRun_examCode_createdAt_idx" ON "AdmitCardGenerationRun"("examCode", "createdAt");

-- CreateIndex
CREATE INDEX "AdmitCardBatchJob_status_createdAt_idx" ON "AdmitCardBatchJob"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCardBatchJob_runId_sequence_key" ON "AdmitCardBatchJob"("runId", "sequence");

-- AddForeignKey
ALTER TABLE "AdmitCard" ADD CONSTRAINT "AdmitCard_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Applicant"("applicationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdmitCardBatchJob" ADD CONSTRAINT "AdmitCardBatchJob_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AdmitCardGenerationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
