import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { app } from "../src/app.js";
import { allocateApplicants, type ApplicantInput, type SeatPoolInput } from "../src/allocation.js";
import { prisma } from "../src/db.js";

const server = createServer(app);
const examCode = `TEST-${randomUUID().slice(0, 12)}`;
const shiftId = `${examCode}-SHIFT1`;
const applicationIds: string[] = [];
let centreShiftId = "";
let baseUrl = "";
const key = process.env.EXAM_OPERATOR_KEY ?? "parikshahub-local-exam-operator-key";


before(async () => {
  process.env.ALLOW_MANUAL_APPLICANT_IMPORT = "true"; // Explicit fixture-only bypass.
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  const centre = await prisma.centre.findUniqueOrThrow({ where: { code: "CTR-001" } });
  await prisma.examShift.create({ data: { id: shiftId, examCode, dayNumber: 1, shiftNumber: 1 } });
  centreShiftId = (await prisma.centreShift.create({ data: { centreId: centre.id, shiftId, totalSeats: 200, groundFloorSeats: 2, scribeSeats: 2, sharedAccessibleSeats: 1 } })).id;
});

after(async () => {
  if (applicationIds.length) {
    await prisma.seatAssignment.deleteMany({ where: { examCode } });
    await prisma.allocationRun.deleteMany({ where: { examCode } });
    await prisma.applicantPreference.deleteMany({ where: { applicantId: { in: applicationIds } } });
    await prisma.applicant.deleteMany({ where: { applicationId: { in: applicationIds } } });
  }
  if (centreShiftId) await prisma.centreShift.deleteMany({ where: { id: centreShiftId } });
  await prisma.examShift.deleteMany({ where: { id: shiftId } });
  server.close();
  await once(server, "close");
  await prisma.$disconnect();
});

async function post(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-exam-operator-key": key }, body: JSON.stringify(body) });
  return { response, data: await response.json() as Record<string, any> };
}

test("Scenario 2 database path: idempotent import, accessibility, capacity and deterministic rerun", async () => {
  const applicants = Array.from({ length: 201 }, (_, index) => {
    const applicationId = randomUUID();
    applicationIds.push(applicationId);
    return { applicationId, candidateId: randomUUID(), fullName: `Scenario Candidate ${index}`, dateOfBirth: new Date(Date.UTC(1980, 0, 1 + index)).toISOString().slice(0, 10), photoObjectKey: `test-photos/${applicationId}.png`, photoVersion: 1, examCode, submittedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), districtPreferences: ["D01", "D02", "D03"], needsGroundFloor: index === 1 || index === 3, needsScribe: index === 2 || index === 3, financiallyCleared: true };
  });
  const imported = await post("/internal/applicants/batch", { applicants });
  assert.equal(imported.response.status, 202);
  assert.equal(imported.data.inserted, 201);
  assert.equal((await post("/internal/applicants/batch", { applicants })).data.inserted, 0);
  const first = await post("/allocations/run", { examCode });
  assert.equal(first.response.status, 201);
  assert.equal(first.data.run.assignedCount, 200);
  assert.equal(first.data.run.unassignedCount, 1);
  const assignments = await prisma.seatAssignment.findMany({ where: { examCode }, include: { applicant: true, centreShift: true } });
  assert.equal(assignments.length, 200);
  assert.equal(new Set(assignments.map((row) => row.applicationId)).size, 200);
  assert.equal(new Set(assignments.map((row) => row.seatNumber)).size, 200);
  assert.ok(assignments.every((row) => row.seatNumber >= 1 && row.seatNumber <= row.centreShift.totalSeats && row.preferenceRank === 1));
  assert.equal(assignments.find((row) => row.applicant.needsGroundFloor && row.applicant.needsScribe)?.accessibilityCategory, "BOTH");
  assert.equal(assignments.find((row) => row.applicant.needsGroundFloor && !row.applicant.needsScribe)?.accessibilityCategory, "GROUND_FLOOR");
  assert.equal(assignments.find((row) => !row.applicant.needsGroundFloor && row.applicant.needsScribe)?.accessibilityCategory, "SCRIBE");
  const snapshot = assignments.map((row) => `${row.applicationId}|${row.centreShiftId}|${row.seatNumber}|${row.accessibilityCategory}`).sort();
  const [second, concurrent] = await Promise.all([post("/allocations/run", { examCode }), post("/allocations/run", { examCode })]);
  assert.equal(second.response.status, 201);
  assert.equal(concurrent.response.status, 201);
  assert.equal(concurrent.data.run.outputHash, first.data.run.outputHash);
  assert.equal(second.data.run.outputHash, first.data.run.outputHash);
  assert.equal(second.data.run.inputHash, first.data.run.inputHash);
  const replay = await prisma.seatAssignment.findMany({ where: { examCode } });
  assert.deepEqual(replay.map((row) => `${row.applicationId}|${row.centreShiftId}|${row.seatNumber}|${row.accessibilityCategory}`).sort(), snapshot);
});

test("Scenario 2 scale: 900,000 applicants fit deterministically with accessible seats and no overbooking", async () => {
  const districts = Array.from({ length: 30 }, (_, index) => `D${String(index + 1).padStart(2, "0")}`);
  const applicants: ApplicantInput[] = Array.from({ length: 900_000 }, (_, index) => {
    const first = index % 30;
    return { applicationId: `APP${String(index).padStart(7, "0")}`, submittedAt: index, districtPreferences: [districts[first]!, districts[(first + 1) % 30]!, districts[(first + 2) % 30]!], needsGroundFloor: index % 25 === 0, needsScribe: index % 97 === 0 };
  });
  const pools: SeatPoolInput[] = [];
  for (let centre = 1; centre <= 450; centre++) for (let shift = 1; shift <= 3; shift++) pools.push({ centreShiftId: `CS-${centre}-${shift}`, districtId: districts[(centre - 1) % 30]!, centreCode: `CTR-${String(centre).padStart(3, "0")}`, shiftOrder: shift, totalSeats: 750, groundFloorSeats: 56, scribeSeats: 32, sharedAccessibleSeats: 24 });
  const poolIndex = new Map(pools.map((pool, index) => [pool.centreShiftId, index]));
  const occupancy = new Uint16Array(pools.length);
  const occupiedSeats = Array.from({ length: pools.length }, () => new Uint8Array(751));
  let emitted = 0;
  let accessErrors = 0;
  
  const first = await allocateApplicants(applicants, pools, async (batch) => {
    for (const row of batch) {
      emitted++;

      const pool = poolIndex.get(row.centreShiftId)!;
      occupancy[pool]++;
      if (row.seatNumber < 1 || row.seatNumber > 750 || occupiedSeats[pool]![row.seatNumber] !== 0) throw new Error("Seat overbooked or assigned twice.");
      occupiedSeats[pool]![row.seatNumber] = 1;
      const n = Number(row.applicationId.slice(3));
      const floor = row.seatNumber <= 56;
      const scribe = row.seatNumber <= 24 || (row.seatNumber >= 57 && row.seatNumber <= 64);
      if ((n % 25 === 0 && !floor) || (n % 97 === 0 && !scribe)) accessErrors++;
    }
  });
  assert.equal(first.eligibleCount, 900_000);
  assert.equal(first.assignedCount, 900_000);
  assert.equal(first.unassignedCount, 0);
  assert.equal(emitted, 900_000);
  assert.equal(accessErrors, 0);
  assert.ok(Array.from(occupancy).every((count, index) => count <= pools[index]!.totalSeats));
  const second = await allocateApplicants(applicants, pools, async () => {});
  assert.equal(second.assignedCount, 900_000);
  assert.equal(second.inputHash, first.inputHash);
  assert.equal(second.outputHash, first.outputHash);
});







