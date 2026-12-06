-- CreateTable
CREATE TABLE "District" (
    "id" VARCHAR(12) NOT NULL,
    "name" VARCHAR(100) NOT NULL,

    CONSTRAINT "District_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExamShift" (
    "id" VARCHAR(60) NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "dayNumber" INTEGER NOT NULL,
    "shiftNumber" INTEGER NOT NULL,

    CONSTRAINT "ExamShift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Centre" (
    "id" UUID NOT NULL,
    "code" VARCHAR(24) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "districtId" VARCHAR(12) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "Centre_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CentreShift" (
    "id" UUID NOT NULL,
    "centreId" UUID NOT NULL,
    "shiftId" VARCHAR(60) NOT NULL,
    "totalSeats" INTEGER NOT NULL,
    "groundFloorSeats" INTEGER NOT NULL DEFAULT 0,
    "scribeSeats" INTEGER NOT NULL DEFAULT 0,
    "sharedAccessibleSeats" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CentreShift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Applicant" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "needsGroundFloor" BOOLEAN NOT NULL DEFAULT false,
    "needsScribe" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Applicant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicantPreference" (
    "id" UUID NOT NULL,
    "applicantId" UUID NOT NULL,
    "districtId" VARCHAR(12) NOT NULL,
    "rank" INTEGER NOT NULL,

    CONSTRAINT "ApplicantPreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SeatAssignment" (
    "id" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "applicationId" UUID NOT NULL,
    "centreShiftId" UUID NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "preferenceRank" INTEGER NOT NULL,
    "accessibilityCategory" VARCHAR(20) NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SeatAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AllocationRun" (
    "id" UUID NOT NULL,
    "examCode" VARCHAR(40) NOT NULL,
    "algorithmVersion" VARCHAR(40) NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "outputHash" CHAR(64) NOT NULL,
    "eligibleCount" INTEGER NOT NULL,
    "assignedCount" INTEGER NOT NULL,
    "unassignedCount" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AllocationRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ExamShift_examCode_dayNumber_shiftNumber_key" ON "ExamShift"("examCode", "dayNumber", "shiftNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Centre_code_key" ON "Centre"("code");

-- CreateIndex
CREATE INDEX "Centre_districtId_code_idx" ON "Centre"("districtId", "code");

-- CreateIndex
CREATE INDEX "CentreShift_shiftId_centreId_idx" ON "CentreShift"("shiftId", "centreId");

-- CreateIndex
CREATE UNIQUE INDEX "CentreShift_centreId_shiftId_key" ON "CentreShift"("centreId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "Applicant_applicationId_key" ON "Applicant"("applicationId");

-- CreateIndex
CREATE INDEX "Applicant_examCode_submittedAt_applicationId_idx" ON "Applicant"("examCode", "submittedAt", "applicationId");

-- CreateIndex
CREATE INDEX "ApplicantPreference_districtId_rank_idx" ON "ApplicantPreference"("districtId", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicantPreference_applicantId_rank_key" ON "ApplicantPreference"("applicantId", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicantPreference_applicantId_districtId_key" ON "ApplicantPreference"("applicantId", "districtId");

-- CreateIndex
CREATE INDEX "SeatAssignment_examCode_centreShiftId_idx" ON "SeatAssignment"("examCode", "centreShiftId");

-- CreateIndex
CREATE UNIQUE INDEX "SeatAssignment_examCode_applicationId_key" ON "SeatAssignment"("examCode", "applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "SeatAssignment_centreShiftId_seatNumber_key" ON "SeatAssignment"("centreShiftId", "seatNumber");

-- CreateIndex
CREATE INDEX "AllocationRun_examCode_startedAt_idx" ON "AllocationRun"("examCode", "startedAt");

-- AddForeignKey
ALTER TABLE "Centre" ADD CONSTRAINT "Centre_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "District"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CentreShift" ADD CONSTRAINT "CentreShift_centreId_fkey" FOREIGN KEY ("centreId") REFERENCES "Centre"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CentreShift" ADD CONSTRAINT "CentreShift_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "ExamShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicantPreference" ADD CONSTRAINT "ApplicantPreference_applicantId_fkey" FOREIGN KEY ("applicantId") REFERENCES "Applicant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicantPreference" ADD CONSTRAINT "ApplicantPreference_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "District"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatAssignment" ADD CONSTRAINT "SeatAssignment_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Applicant"("applicationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatAssignment" ADD CONSTRAINT "SeatAssignment_centreShiftId_fkey" FOREIGN KEY ("centreShiftId") REFERENCES "CentreShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
