-- AlterTable
ALTER TABLE "Application" ADD COLUMN     "needsGroundFloor" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "needsScribe" BOOLEAN NOT NULL DEFAULT false;
