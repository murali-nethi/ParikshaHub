-- AlterTable
ALTER TABLE "Candidate" ADD COLUMN     "photoObjectKey" VARCHAR(500),
ADD COLUMN     "photoVersion" INTEGER NOT NULL DEFAULT 0;
