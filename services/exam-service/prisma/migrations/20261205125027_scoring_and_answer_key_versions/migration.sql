-- CreateEnum
CREATE TYPE "AnswerKeyStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');

-- CreateEnum
CREATE TYPE "ScoringRunStatus" AS ENUM ('PENDING', 'PUBLISHED', 'PROCESSING', 'FINALIZING', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "AnswerSheet" ADD COLUMN     "responses" JSONB;

-- AlterTable
ALTER TABLE "AnswerSheetUpload" ADD COLUMN     "responses" JSONB;

-- AlterTable
ALTER TABLE "Applicant" ADD COLUMN     "dateOfBirth" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "AnswerKeyVersion" (
    "id" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "AnswerKeyStatus" NOT NULL DEFAULT 'DRAFT',
    "questions" JSONB NOT NULL,
    "changes" JSONB NOT NULL,
    "revisionReason" VARCHAR(1000) NOT NULL,
    "createdBy" VARCHAR(100) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnswerKeyVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScoringRun" (
    "id" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "keyVersionId" UUID NOT NULL,
    "previousRunId" UUID,
    "status" "ScoringRunStatus" NOT NULL DEFAULT 'PENDING',
    "totalSheets" INTEGER NOT NULL,
    "processedSheets" INTEGER NOT NULL DEFAULT 0,
    "lastApplicationId" UUID,
    "workerId" VARCHAR(100),
    "leaseExpiresAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "ScoringRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScoreResult" (
    "id" UUID NOT NULL,
    "scoringRunId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "answerSheetId" UUID NOT NULL,
    "keyVersionId" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "shiftId" VARCHAR(60) NOT NULL,
    "dateOfBirth" TIMESTAMP(3),
    "rawMarks" DECIMAL(8,2) NOT NULL,
    "normalizedMarks" DECIMAL(8,2),
    "shiftMean" DECIMAL(8,4),
    "shiftStdDev" DECIMAL(8,4),
    "overallMean" DECIMAL(8,4),
    "overallStdDev" DECIMAL(8,4),
    "correctCount" INTEGER NOT NULL,
    "wrongCount" INTEGER NOT NULL,
    "blankCount" INTEGER NOT NULL,
    "droppedCount" INTEGER NOT NULL,
    "meritRank" INTEGER,
    "priorRawMarks" DECIMAL(8,2),
    "priorNormalizedMarks" DECIMAL(8,2),
    "priorMeritRank" INTEGER,
    "rawChange" DECIMAL(8,2),
    "normalizedChange" DECIMAL(8,2),
    "questionChanges" JSONB NOT NULL,
    "markChangeExplanation" VARCHAR(2000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScoreResult_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AnswerKeyVersion_examCode_status_version_idx" ON "AnswerKeyVersion"("examCode", "status", "version");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerKeyVersion_examCode_version_key" ON "AnswerKeyVersion"("examCode", "version");

-- CreateIndex
CREATE INDEX "ScoringRun_examCode_status_createdAt_idx" ON "ScoringRun"("examCode", "status", "createdAt");

-- CreateIndex
CREATE INDEX "ScoringRun_previousRunId_idx" ON "ScoringRun"("previousRunId");

-- CreateIndex
CREATE INDEX "ScoreResult_scoringRunId_meritRank_idx" ON "ScoreResult"("scoringRunId", "meritRank");

-- CreateIndex
CREATE INDEX "ScoreResult_examCode_applicationId_createdAt_idx" ON "ScoreResult"("examCode", "applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "ScoreResult_answerSheetId_idx" ON "ScoreResult"("answerSheetId");

-- CreateIndex
CREATE UNIQUE INDEX "ScoreResult_scoringRunId_applicationId_key" ON "ScoreResult"("scoringRunId", "applicationId");

-- AddForeignKey
ALTER TABLE "ScoringRun" ADD CONSTRAINT "ScoringRun_keyVersionId_fkey" FOREIGN KEY ("keyVersionId") REFERENCES "AnswerKeyVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScoringRun" ADD CONSTRAINT "ScoringRun_previousRunId_fkey" FOREIGN KEY ("previousRunId") REFERENCES "ScoringRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScoreResult" ADD CONSTRAINT "ScoreResult_scoringRunId_fkey" FOREIGN KEY ("scoringRunId") REFERENCES "ScoringRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScoreResult" ADD CONSTRAINT "ScoreResult_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Applicant"("applicationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScoreResult" ADD CONSTRAINT "ScoreResult_answerSheetId_fkey" FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScoreResult" ADD CONSTRAINT "ScoreResult_keyVersionId_fkey" FOREIGN KEY ("keyVersionId") REFERENCES "AnswerKeyVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScoreResult" ADD CONSTRAINT "ScoreResult_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "ExamShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
