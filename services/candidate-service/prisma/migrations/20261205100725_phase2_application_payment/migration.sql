-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'PAID', 'FAILED');

-- CreateEnum
CREATE TYPE "WaiverStatus" AS ENUM ('NONE', 'REQUESTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "GatewayChargeStatus" AS ENUM ('SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "Candidate" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Candidate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "District" (
    "id" VARCHAR(12) NOT NULL,
    "name" VARCHAR(100) NOT NULL,

    CONSTRAINT "District_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Application" (
    "id" UUID NOT NULL,
    "candidateId" UUID NOT NULL,
    "examId" VARCHAR(40) NOT NULL DEFAULT 'SRE-2026',
    "status" VARCHAR(24) NOT NULL DEFAULT 'SUBMITTED',
    "waiverStatus" "WaiverStatus" NOT NULL DEFAULT 'NONE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Application_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationPreference" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "districtId" VARCHAR(12) NOT NULL,
    "rank" INTEGER NOT NULL,

    CONSTRAINT "ApplicationPreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "waiverStatus" "WaiverStatus" NOT NULL DEFAULT 'NONE',
    "idempotencyKey" VARCHAR(100) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayCharge" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "providerRef" VARCHAR(100) NOT NULL,
    "idempotencyKey" VARCHAR(100) NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "status" "GatewayChargeStatus" NOT NULL DEFAULT 'SUCCEEDED',
    "chargedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GatewayCharge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentCallbackReceipt" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "providerEventId" VARCHAR(120) NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "providerOccurredAt" TIMESTAMP(3),

    CONSTRAINT "PaymentCallbackReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" UUID NOT NULL,
    "aggregateType" VARCHAR(50) NOT NULL,
    "aggregateId" VARCHAR(100) NOT NULL,
    "eventType" VARCHAR(100) NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Candidate_email_key" ON "Candidate"("email");

-- CreateIndex
CREATE INDEX "Application_examId_createdAt_idx" ON "Application"("examId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Application_candidateId_examId_key" ON "Application"("candidateId", "examId");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicationPreference_applicationId_rank_key" ON "ApplicationPreference"("applicationId", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicationPreference_applicationId_districtId_key" ON "ApplicationPreference"("applicationId", "districtId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_applicationId_key" ON "Payment"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "Payment"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Payment_status_createdAt_idx" ON "Payment"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayCharge_paymentId_key" ON "GatewayCharge"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayCharge_providerRef_key" ON "GatewayCharge"("providerRef");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayCharge_idempotencyKey_key" ON "GatewayCharge"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentCallbackReceipt_providerEventId_key" ON "PaymentCallbackReceipt"("providerEventId");

-- CreateIndex
CREATE INDEX "PaymentCallbackReceipt_paymentId_receivedAt_idx" ON "PaymentCallbackReceipt"("paymentId", "receivedAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_createdAt_idx" ON "OutboxEvent"("publishedAt", "createdAt");

-- AddForeignKey
ALTER TABLE "Application" ADD CONSTRAINT "Application_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationPreference" ADD CONSTRAINT "ApplicationPreference_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationPreference" ADD CONSTRAINT "ApplicationPreference_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "District"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatewayCharge" ADD CONSTRAINT "GatewayCharge_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentCallbackReceipt" ADD CONSTRAINT "PaymentCallbackReceipt_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
