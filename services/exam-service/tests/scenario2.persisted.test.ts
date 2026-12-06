import assert from "node:assert/strict";
import { test, after } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";

if (!process.env.WORK_QUEUE_NAMESPACE?.startsWith("parikshahub_mandatory_")) throw new Error("Run with the isolated mandatory runner");
const count = Number(process.env.SCENARIO2_PERSISTED_COUNT ?? 2000);
if (!Number.isInteger(count) || count < 1 || count > 900000) throw new Error("Persisted count must be 1..900000");
const examCode = `S2DB-${randomUUID().slice(0, 8)}`;
const server = createServer(app);
after(async () => { server.close(); await prisma.$disconnect(); });

test(`Scenario 2: persist and deterministically allocate ${count} applicants through HTTP`, { timeout: 1_200_000 }, async () => {
  await prisma.$executeRaw`INSERT INTO "ExamShift" (id,"examCode","dayNumber","shiftNumber") SELECT ${examCode} || '-SHIFT' || g, ${examCode}, CASE WHEN g=3 THEN 2 ELSE 1 END, CASE WHEN g=3 THEN 1 ELSE g END FROM generate_series(1,3) g`;
  await prisma.$executeRaw`INSERT INTO "CentreShift" (id,"centreId","shiftId","totalSeats","groundFloorSeats","scribeSeats","sharedAccessibleSeats") SELECT gen_random_uuid(),c.id,s.id,750,56,32,24 FROM "Centre" c CROSS JOIN "ExamShift" s WHERE s."examCode"=${examCode}`;
  await prisma.$executeRaw`INSERT INTO "Applicant" (id,"applicationId","examCode","submittedAt","needsGroundFloor","needsScribe","candidateId","fullName","photoVersion") SELECT md5(${examCode} || ':' || g)::uuid,md5(${examCode} || ':' || g)::uuid,${examCode},TIMESTAMP '2026-01-01' + (g || ' milliseconds')::interval, ((g-1)/30)%25=0, ((g-1)/30)%100=0,md5('candidate:' || ${examCode} || ':' || g)::uuid,'Persisted fixture ' || g,0 FROM generate_series(1,${count}::int) g`;
  await prisma.$executeRaw`INSERT INTO "ApplicantPreference" (id,"applicantId","districtId",rank) SELECT gen_random_uuid(),md5(${examCode} || ':' || g)::uuid,'D' || lpad((((g-1)+(r-1))%30+1)::text,2,'0'),r FROM generate_series(1,${count}::int) g CROSS JOIN generate_series(1,3) r`;
  console.log(`Persisted ${count} applicants and ${count * 3} preferences; starting real allocation API`);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/allocations/run`;
  const allocate = async () => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY! }, body: JSON.stringify({ examCode }) });
    const data = await response.json() as any; assert.equal(response.status, 201, JSON.stringify(data)); return data.run;
  };
  const first = await allocate(); console.log(`First persisted allocation completed: ${first.assignedCount}`);
  assert.equal(first.assignedCount, count); assert.equal(first.unassignedCount, 0);
  const second = await allocate();
  assert.equal(second.inputHash, first.inputHash); assert.equal(second.outputHash, first.outputHash);
  const [stats] = await prisma.$queryRaw<{ n: bigint; uniqueApplicants: bigint; uniqueSeats: bigint; invalid: bigint }[]>`
    SELECT count(*) n,count(DISTINCT s."applicationId") AS "uniqueApplicants",count(DISTINCT (s."centreShiftId",s."seatNumber")) AS "uniqueSeats",
      count(*) FILTER (WHERE s."seatNumber"<1 OR s."seatNumber">c."totalSeats" OR (a."needsGroundFloor" AND s."accessibilityCategory" NOT IN ('GROUND_FLOOR','BOTH')) OR (a."needsScribe" AND s."accessibilityCategory" NOT IN ('SCRIBE','BOTH'))) AS invalid
    FROM "SeatAssignment" s JOIN "Applicant" a ON a."applicationId"=s."applicationId" JOIN "CentreShift" c ON c.id=s."centreShiftId" WHERE s."examCode"=${examCode}`;
  assert.equal(Number(stats!.n), count); assert.equal(Number(stats!.uniqueApplicants), count); assert.equal(Number(stats!.uniqueSeats), count); assert.equal(Number(stats!.invalid), 0);
  console.log(JSON.stringify({ persistedApplicants: count, inputHash: first.inputHash, outputHash: first.outputHash, firstMs: Date.parse(first.completedAt)-Date.parse(first.startedAt), secondMs: Date.parse(second.completedAt)-Date.parse(second.startedAt) }));
});
