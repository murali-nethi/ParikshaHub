-- CreateEnum
CREATE TYPE "AnswerSheetBatchStatus" AS ENUM ('RECEIVING', 'COMPLETED', 'REVIEW');

-- AlterTable
ALTER TABLE "AnswerSheetUpload" ADD COLUMN "batchId" VARCHAR(120),
ADD COLUMN "batchIndex" INTEGER,
ADD COLUMN "batchSize" INTEGER;

-- CreateTable
CREATE TABLE "AnswerSheetBatch" (
    "id" UUID NOT NULL,
    "batchId" VARCHAR(120) NOT NULL,
    "scanHubId" VARCHAR(60) NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "expectedSheets" INTEGER NOT NULL,
    "status" "AnswerSheetBatchStatus" NOT NULL DEFAULT 'RECEIVING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AnswerSheetBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheetBatch_batchId_key" ON "AnswerSheetBatch"("batchId");
CREATE INDEX "AnswerSheetBatch_examCode_status_createdAt_idx" ON "AnswerSheetBatch"("examCode", "status", "createdAt");
CREATE UNIQUE INDEX "AnswerSheetUpload_batchId_batchIndex_key" ON "AnswerSheetUpload"("batchId", "batchIndex");

-- AddForeignKey
ALTER TABLE "AnswerSheetUpload" ADD CONSTRAINT "AnswerSheetUpload_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "AnswerSheetBatch"("batchId") ON DELETE RESTRICT ON UPDATE CASCADE;
