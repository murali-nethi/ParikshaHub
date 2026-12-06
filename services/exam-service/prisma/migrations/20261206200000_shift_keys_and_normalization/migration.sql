ALTER TABLE "AnswerKeyVersion" ADD COLUMN "shiftId" VARCHAR(60) NOT NULL DEFAULT '*';
DROP INDEX "AnswerKeyVersion_examCode_version_key";
CREATE UNIQUE INDEX "AnswerKeyVersion_examCode_shiftId_version_key" ON "AnswerKeyVersion"("examCode","shiftId",version);
ALTER TABLE "ScoringRun" ADD COLUMN "keyManifest" JSONB;
ALTER TABLE "ScoringRun" ADD COLUMN "normalization" JSONB;
ALTER TABLE "ScoringRun" ADD COLUMN "normalizationVersion" VARCHAR(60) NOT NULL DEFAULT 'zscore-population-v1';
