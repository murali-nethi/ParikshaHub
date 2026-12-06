import { PermanentEventError, type EventHandler } from "@parikshahub/events";
import { randomUUID } from "node:crypto";

export const handleApplicantEligible: EventHandler = async (tx, event) => {
  if (event.eventType !== "ApplicantEligible") throw new PermanentEventError("Wrong consumer");
  const a = event.payload;
  // Same lock as allocation: admission cannot change the input population during a run.
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [a.examId]);
  const existing = await tx.query('SELECT "candidateId", "examCode" FROM "Applicant" WHERE "applicationId"=$1', [a.applicationId]);
  if (existing.rowCount) {
    if (existing.rows[0].candidateId !== a.candidateId || existing.rows[0].examCode !== a.examId) throw new PermanentEventError("Conflicting applicant identity");
    return;
  }
  await tx.query('INSERT INTO "Applicant" (id,"applicationId","examCode","submittedAt","needsGroundFloor","needsScribe","candidateId","fullName","photoObjectKey","photoVersion","dateOfBirth") VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [a.applicationId, a.examId, a.submittedAt, a.needsGroundFloor, a.needsScribe, a.candidateId, a.fullName, a.photoObjectKey, a.photoVersion, a.dateOfBirth]);
  for (const [index, districtId] of a.districtPreferences.entries()) {
    await tx.query('INSERT INTO "ApplicantPreference" (id,"applicantId","districtId",rank) VALUES ($1,$2,$3,$4)', [randomUUID(), a.applicationId, districtId, index + 1]);
  }
};
