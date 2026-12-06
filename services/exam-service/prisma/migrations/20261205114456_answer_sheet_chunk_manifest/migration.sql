/*
  Warnings:

  - Added the required column `chunkSize` to the `AnswerSheetUpload` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "AnswerSheetUpload" ADD COLUMN     "chunkSize" INTEGER NOT NULL;
