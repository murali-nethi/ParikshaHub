-- CreateEnum
CREATE TYPE "AnswerSheetUploadStatus" AS ENUM ('UPLOADING', 'FINALIZING', 'INGESTED', 'DUPLICATE', 'REVIEW', 'FAILED');

-- CreateEnum
CREATE TYPE "AnswerSheetStatus" AS ENUM ('INGESTED', 'ACCEPTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "AnswerSheetReviewStatus" AS ENUM ('OPEN', 'ACCEPTED', 'REJECTED');

-- CreateTable
CREATE TABLE "AnswerSheetUpload" (
    "id" UUID NOT NULL,
    "scanHubId" VARCHAR(60) NOT NULL,
    "scanId" VARCHAR(120) NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "applicationId" UUID,
    "cardVersion" INTEGER,
    "expectedSha256" CHAR(64) NOT NULL,
    "expectedSize" INTEGER NOT NULL,
    "expectedParts" INTEGER NOT NULL,
    "contentType" VARCHAR(100) NOT NULL,
    "verificationError" VARCHAR(500),
    "status" "AnswerSheetUploadStatus" NOT NULL DEFAULT 'UPLOADING',
    "finalizeLeaseExpiresAt" TIMESTAMP(3),
    "objectKey" VARCHAR(500),
    "lastError" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AnswerSheetUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnswerSheetChunk" (
    "id" UUID NOT NULL,
    "uploadId" UUID NOT NULL,
    "partNumber" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "objectKey" VARCHAR(500) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnswerSheetChunk_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnswerSheet" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "uploadId" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "cardVersion" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "objectKey" VARCHAR(500) NOT NULL,
    "status" "AnswerSheetStatus" NOT NULL DEFAULT 'INGESTED',
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnswerSheet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnswerSheetReview" (
    "id" UUID NOT NULL,
    "uploadId" UUID NOT NULL,
    "answerSheetId" UUID,
    "applicationId" UUID,
    "reason" VARCHAR(500) NOT NULL,
    "status" "AnswerSheetReviewStatus" NOT NULL DEFAULT 'OPEN',
    "notes" VARCHAR(1000),
    "reviewedBy" VARCHAR(100),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),

    CONSTRAINT "AnswerSheetReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AnswerSheetUpload_status_createdAt_idx" ON "AnswerSheetUpload"("status", "createdAt");

-- CreateIndex
CREATE INDEX "AnswerSheetUpload_applicationId_status_idx" ON "AnswerSheetUpload"("applicationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheetUpload_scanHubId_scanId_key" ON "AnswerSheetUpload"("scanHubId", "scanId");

-- CreateIndex
CREATE INDEX "AnswerSheetChunk_uploadId_partNumber_idx" ON "AnswerSheetChunk"("uploadId", "partNumber");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheetChunk_uploadId_partNumber_key" ON "AnswerSheetChunk"("uploadId", "partNumber");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheet_applicationId_key" ON "AnswerSheet"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheet_uploadId_key" ON "AnswerSheet"("uploadId");

-- CreateIndex
CREATE INDEX "AnswerSheet_examCode_status_scannedAt_idx" ON "AnswerSheet"("examCode", "status", "scannedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheetReview_uploadId_key" ON "AnswerSheetReview"("uploadId");

-- CreateIndex
CREATE INDEX "AnswerSheetReview_status_createdAt_idx" ON "AnswerSheetReview"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "AnswerSheetChunk" ADD CONSTRAINT "AnswerSheetChunk_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "AnswerSheetUpload"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnswerSheet" ADD CONSTRAINT "AnswerSheet_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Applicant"("applicationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnswerSheet" ADD CONSTRAINT "AnswerSheet_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "AnswerSheetUpload"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnswerSheetReview" ADD CONSTRAINT "AnswerSheetReview_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "AnswerSheetUpload"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnswerSheetReview" ADD CONSTRAINT "AnswerSheetReview_answerSheetId_fkey" FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
