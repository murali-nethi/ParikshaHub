ALTER TABLE "AnswerKeyVersion" ADD COLUMN "isFinal" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "finalizedAt" TIMESTAMP(3), ADD COLUMN "finalizedBy" VARCHAR(100);
ALTER TABLE "ResultPublication" ADD COLUMN revision INTEGER, ADD COLUMN "revisionReason" VARCHAR(1000) NOT NULL DEFAULT 'Legacy publication', ADD COLUMN "failureReason" VARCHAR(1000);
WITH numbered AS (SELECT id, row_number() OVER(PARTITION BY "examCode" ORDER BY "createdAt",id) n FROM "ResultPublication") UPDATE "ResultPublication" p SET revision=n.n FROM numbered n WHERE p.id=n.id;
ALTER TABLE "ResultPublication" ALTER COLUMN revision SET NOT NULL;
CREATE UNIQUE INDEX "ResultPublication_examCode_revision_key" ON "ResultPublication"("examCode",revision);
