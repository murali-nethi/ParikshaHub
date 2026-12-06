ALTER TABLE "ResultProjection" ADD COLUMN revision INTEGER, ADD COLUMN "revisionReason" VARCHAR(1000) NOT NULL DEFAULT 'Legacy publication';
WITH numbered AS (SELECT id,row_number() OVER(PARTITION BY "examId" ORDER BY "publishedAt",id) n FROM "ResultProjection") UPDATE "ResultProjection" p SET revision=n.n FROM numbered n WHERE p.id=n.id;
ALTER TABLE "ResultProjection" ALTER COLUMN revision SET NOT NULL;
CREATE UNIQUE INDEX "ResultProjection_examId_revision_key" ON "ResultProjection"("examId",revision);
CREATE UNIQUE INDEX "ResultProjection_publicationId_key" ON "ResultProjection"("publicationId");
ALTER TABLE "PublishedResult" ADD COLUMN revision INTEGER NOT NULL DEFAULT 1, ADD COLUMN "revisionReason" VARCHAR(1000) NOT NULL DEFAULT 'Legacy publication';
UPDATE "PublishedResult" r SET revision=p.revision FROM "ResultProjection" p WHERE p."publicationId"=r."publicationId";
DROP INDEX "PublishedResult_applicationId_examId_key";
CREATE UNIQUE INDEX "PublishedResult_applicationId_publicationId_key" ON "PublishedResult"("applicationId","publicationId");
CREATE INDEX "PublishedResult_publicationId_idx" ON "PublishedResult"("publicationId");
CREATE TABLE "ResultRelease" ("examId" VARCHAR(40) PRIMARY KEY,"publicationId" UUID NOT NULL,revision INTEGER NOT NULL,"activatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "ResultRelease_publicationId_key" ON "ResultRelease"("publicationId");
-- Preserve only complete legacy cohorts; never expose a partially overwritten old projection.
INSERT INTO "ResultRelease" ("examId","publicationId",revision)
SELECT DISTINCT ON (p."examId") p."examId",p."publicationId",p.revision FROM "ResultProjection" p
WHERE p.status='COMPLETED' AND p."publishedAt"<=CURRENT_TIMESTAMP AND p."totalCount">0
AND p."totalCount"=(SELECT count(*) FROM "PublishedResult" r WHERE r."publicationId"=p."publicationId")
ORDER BY p."examId",p.revision DESC;
