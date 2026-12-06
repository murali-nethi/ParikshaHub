/*
  Warnings:

  - Added the required column `totalCount` to the `ResultProjection` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "ResultProjection" ADD COLUMN     "totalCount" INTEGER NOT NULL;
