import assert from "node:assert/strict";
import { test } from "node:test";
import { allocateApplicants, type ApplicantInput, type SeatAssignmentOutput, type SeatPoolInput } from "../src/allocation.js";

test("Allocation rejects duplicate inventory and impossible accessibility capacities", async () => {
  const pool: SeatPoolInput = { centreShiftId: "test-slot", districtId: "D01", centreCode: "TEST", shiftOrder: 1, totalSeats: 10, groundFloorSeats: 6, scribeSeats: 6, sharedAccessibleSeats: 2 };
  await assert.rejects(allocateApplicants([], [pool, pool], async () => {}), /Duplicate centre-shift/);
  await assert.rejects(allocateApplicants([], [{ ...pool, sharedAccessibleSeats: 1 }], async () => {}), /Invalid seat inventory/);
  await assert.rejects(allocateApplicants([], [{ ...pool, groundFloorSeats: 6.5 }], async () => {}), /Invalid seat inventory/);
});

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function shuffled<T>(values: T[], random: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [result[index], result[swap]] = [result[swap]!, result[index]!];
  }
  return result;
}

async function run(applicants: ApplicantInput[], pools: SeatPoolInput[]) {
  const assignments: SeatAssignmentOutput[] = [];
  const summary = await allocateApplicants(applicants, pools, async (batch) => { assignments.push(...batch); }, 37);
  return { summary, assignments };
}

test("randomized allocation invariants hold across seeded applicant and seat layouts", async () => {
  for (let seed = 1; seed <= 32; seed++) {
    const random = seededRandom(seed);
    const districts = Array.from({ length: 8 }, (_, index) => `D${String(index + 1).padStart(2, "0")}`);
    const pools: SeatPoolInput[] = districts.map((districtId, index) => {
      const groundFloorSeats = Math.floor(random() * 9);
      const scribeSeats = Math.floor(random() * 9);
      const sharedAccessibleSeats = Math.floor(random() * (Math.min(groundFloorSeats, scribeSeats) + 1));
      return {
        centreShiftId: `seed-${seed}-shift-${index}`,
        districtId,
        centreCode: `CTR-${String(index + 1).padStart(3, "0")}`,
        shiftOrder: 1 + Math.floor(random() * 3),
        totalSeats: 40,
        groundFloorSeats,
        scribeSeats,
        sharedAccessibleSeats,
      };
    });
    const applicants: ApplicantInput[] = Array.from({ length: 160 }, (_, index) => ({
      applicationId: `seed-${seed}-app-${String(index).padStart(4, "0")}`,
      submittedAt: Math.floor(random() * 30),
      districtPreferences: shuffled(districts, random).slice(0, 3),
      needsGroundFloor: random() < 0.16,
      needsScribe: random() < 0.12,
    }));

    const first = await run(applicants, pools);
    const replay = await run([...applicants].reverse(), [...pools].reverse());
    const applicantById = new Map(applicants.map((applicant) => [applicant.applicationId, applicant]));
    const poolById = new Map(pools.map((pool) => [pool.centreShiftId, pool]));
    const assignedApplicants = new Set<string>();
    const occupiedSeats = new Set<string>();
    const occupancy = new Map<string, number>();

    for (const assignment of first.assignments) {
      const applicant = applicantById.get(assignment.applicationId);
      const pool = poolById.get(assignment.centreShiftId);
      assert.ok(applicant, `seed ${seed}: assignment references an unknown applicant`);
      assert.ok(pool, `seed ${seed}: assignment references an unknown seat pool`);
      assert.equal(assignedApplicants.has(assignment.applicationId), false, `seed ${seed}: applicant assigned twice`);
      assignedApplicants.add(assignment.applicationId);
      const seatKey = `${assignment.centreShiftId}:${assignment.seatNumber}`;
      assert.equal(occupiedSeats.has(seatKey), false, `seed ${seed}: seat assigned twice`);
      occupiedSeats.add(seatKey);
      occupancy.set(pool.centreShiftId, (occupancy.get(pool.centreShiftId) ?? 0) + 1);
      assert.ok(assignment.seatNumber >= 1 && assignment.seatNumber <= pool.totalSeats, `seed ${seed}: seat is outside capacity`);
      assert.equal(applicant.districtPreferences[assignment.preferenceRank - 1], pool.districtId, `seed ${seed}: assignment is outside the recorded preference round`);

      const scribeEnd = pool.groundFloorSeats + pool.scribeSeats - pool.sharedAccessibleSeats;
      if (applicant.needsGroundFloor) assert.ok(assignment.seatNumber <= pool.groundFloorSeats, `seed ${seed}: ground-floor need not met`);
      if (applicant.needsScribe) assert.ok(assignment.seatNumber <= pool.sharedAccessibleSeats || (assignment.seatNumber > pool.groundFloorSeats && assignment.seatNumber <= scribeEnd), `seed ${seed}: scribe need not met`);
    }

    assert.equal(first.summary.eligibleCount, applicants.length);
    assert.equal(first.summary.assignedCount, first.assignments.length);
    assert.equal(first.summary.unassignedCount, applicants.length - first.assignments.length);
    assert.equal(first.summary.assignedCount + first.summary.unassignedCount, first.summary.eligibleCount);
    assert.ok([...occupancy].every(([poolId, count]) => count <= poolById.get(poolId)!.totalSeats), `seed ${seed}: pool overbooked`);
    assert.equal(replay.summary.inputHash, first.summary.inputHash, `seed ${seed}: input hash changed after reordering`);
    assert.equal(replay.summary.outputHash, first.summary.outputHash, `seed ${seed}: output hash changed after reordering`);
    const serialize = (rows: SeatAssignmentOutput[]) => rows.map((row) => `${row.applicationId}|${row.centreShiftId}|${row.seatNumber}|${row.preferenceRank}|${row.accessibilityCategory}`).sort();
    assert.deepEqual(serialize(replay.assignments), serialize(first.assignments), `seed ${seed}: assignment set changed after reordering`);
  }
});
