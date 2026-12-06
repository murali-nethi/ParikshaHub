-- AlterTable
ALTER TABLE "AnswerSheetUpload" ADD COLUMN     "actualSha256" CHAR(64),
ADD COLUMN     "receivedSize" INTEGER;
