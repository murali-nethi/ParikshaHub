import { createHash } from "node:crypto";

export type ApplicantInput = {
  applicationId: string;
  submittedAt: Date | string | number;
  districtPreferences: readonly string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  assigned?: boolean;
};

export type SeatPoolInput = {
  centreShiftId: string;
  districtId: string;
  centreCode: string;
  shiftOrder: number;
  totalSeats: number;
  groundFloorSeats: number;
  scribeSeats: number;
  sharedAccessibleSeats: number;
};

export type SeatAssignmentOutput = {
  applicationId: string;
  centreShiftId: string;
  seatNumber: number;
  preferenceRank: number;
  accessibilityCategory: "BOTH" | "GROUND_FLOOR" | "SCRIBE" | "STANDARD";
};

type Category = "combined" | "groundOnly" | "scribeOnly" | "standard";
type SeatPoolState = SeatPoolInput & { used: Record<Category, number> };

function timestamp(value: Date | string | number): number {
  if (typeof value === "number") return value;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function seatCategory(applicant: ApplicantInput, pool: SeatPoolState, allowSharedForSingle: boolean): { seatNumber: number; category: SeatAssignmentOutput["accessibilityCategory"] } | undefined {
  const bothCapacity = pool.sharedAccessibleSeats;
  const groundOnlyCapacity = pool.groundFloorSeats - bothCapacity;
  const scribeOnlyCapacity = pool.scribeSeats - bothCapacity;
  const standardCapacity = pool.totalSeats - pool.groundFloorSeats - pool.scribeSeats + bothCapacity;
  const starts: Record<Category, number> = {
    combined: 1,
    groundOnly: bothCapacity + 1,
    scribeOnly: pool.groundFloorSeats + 1,
    standard: pool.groundFloorSeats + pool.scribeSeats - bothCapacity + 1,
  };
  const capacities: Record<Category, number> = {
    combined: bothCapacity,
    groundOnly: groundOnlyCapacity,
    scribeOnly: scribeOnlyCapacity,
    standard: standardCapacity,
  };
  const choices: Category[] = applicant.needsGroundFloor && applicant.needsScribe
    ? ["combined"]
    : applicant.needsGroundFloor
      ? (allowSharedForSingle ? ["groundOnly", "combined"] : ["groundOnly"])
      : applicant.needsScribe
        ? (allowSharedForSingle ? ["scribeOnly", "combined"] : ["scribeOnly"])
        : ["standard"];
  for (const category of choices) {
    if (pool.used[category] >= capacities[category]) continue;
    const seatNumber = starts[category] + pool.used[category];
    pool.used[category] += 1;
    const label = category === "combined" ? "BOTH" : category === "groundOnly" ? "GROUND_FLOOR" : category === "scribeOnly" ? "SCRIBE" : "STANDARD";
    return { seatNumber, category: label };
  }
  return undefined;
}

export async function allocateApplicants(
  applicants: ApplicantInput[],
  inputPools: SeatPoolInput[],
  flush: (batch: SeatAssignmentOutput[]) => Promise<void>,
  batchSize = 2_500,
) {
  const duplicateIds = new Set<string>();
  for (const applicant of applicants) {
    if (duplicateIds.has(applicant.applicationId)) throw new Error(`Duplicate application ID: ${applicant.applicationId}`);
    duplicateIds.add(applicant.applicationId);
    if (applicant.districtPreferences.length !== 3 || new Set(applicant.districtPreferences).size !== 3) throw new Error(`Application ${applicant.applicationId} must have three distinct district preferences.`);
    if (!Number.isFinite(timestamp(applicant.submittedAt))) throw new Error(`Application ${applicant.applicationId} has an invalid submission time.`);
    applicant.assigned = false;
  }
  duplicateIds.clear();

  if (new Set(inputPools.map(pool => pool.centreShiftId)).size !== inputPools.length) throw new Error("Duplicate centre-shift inventory.");
  const pools: SeatPoolState[] = inputPools.map((pool) => {
    const { totalSeats, groundFloorSeats, scribeSeats, sharedAccessibleSeats } = pool;
    if (![totalSeats, groundFloorSeats, scribeSeats, sharedAccessibleSeats].every(Number.isInteger) || totalSeats < 0 || groundFloorSeats < 0 || scribeSeats < 0 || sharedAccessibleSeats < 0 || groundFloorSeats > totalSeats || scribeSeats > totalSeats || sharedAccessibleSeats > Math.min(groundFloorSeats, scribeSeats) || groundFloorSeats + scribeSeats - sharedAccessibleSeats > totalSeats) throw new Error(`Invalid seat inventory for ${pool.centreShiftId}.`);
    return { ...pool, used: { combined: 0, groundOnly: 0, scribeOnly: 0, standard: 0 } };
  }).sort((a, b) => a.shiftOrder - b.shiftOrder || compareText(a.centreCode, b.centreCode) || compareText(a.centreShiftId, b.centreShiftId));

  const orderedApplicants = [...applicants].sort((a, b) => timestamp(a.submittedAt) - timestamp(b.submittedAt) || compareText(a.applicationId, b.applicationId));
  const inputHash = createHash("sha256");
  for (const pool of pools) inputHash.update(`P|${pool.centreShiftId}|${pool.districtId}|${pool.centreCode}|${pool.shiftOrder}|${pool.totalSeats}|${pool.groundFloorSeats}|${pool.scribeSeats}|${pool.sharedAccessibleSeats}\n`);
  for (const applicant of orderedApplicants) inputHash.update(`A|${applicant.applicationId}|${timestamp(applicant.submittedAt)}|${applicant.needsGroundFloor ? 1 : 0}|${applicant.needsScribe ? 1 : 0}|${applicant.districtPreferences.join(",")}\n`);
  const inputHashValue = inputHash.digest("hex");

  const queues: ApplicantInput[][] = [[], [], []];
  for (const applicant of orderedApplicants) for (let rank = 0; rank < 3; rank++) queues[rank]!.push(applicant);
  const byDistrict = new Map<string, SeatPoolState[]>();
  for (const pool of pools) {
    const group = byDistrict.get(pool.districtId) ?? [];
    group.push(pool);
    byDistrict.set(pool.districtId, group);
  }

  const outputHash = createHash("sha256");
  let assignedCount = 0;
  let batch: SeatAssignmentOutput[] = [];
  const deliver = async () => {
    if (batch.length) { const completed = batch; batch = []; await flush(completed); }
  };
  for (let rank = 0; rank < 3; rank++) {
    const preferenceQueue = queues[rank]!;
    const pendingBoth = new Map<string, number>();
    for (const applicant of preferenceQueue) {
      if (!applicant.assigned && applicant.needsGroundFloor && applicant.needsScribe) {
        const districtId = applicant.districtPreferences[rank]!;
        pendingBoth.set(districtId, (pendingBoth.get(districtId) ?? 0) + 1);
      }
    }
    const remainingShared = new Map<string, number>();
    for (const pool of pools) remainingShared.set(pool.districtId, (remainingShared.get(pool.districtId) ?? 0) + pool.sharedAccessibleSeats - pool.used.combined);
    const spareShared = new Map<string, number>();
    for (const [districtId, seats] of remainingShared) spareShared.set(districtId, Math.max(0, seats - (pendingBoth.get(districtId) ?? 0)));

    // Application time remains the order within each preference round. Shared seats are protected for earlier still-unassigned applicants who need both features.
    for (const applicant of preferenceQueue) {
      if (applicant.assigned) continue;
      const districtId = applicant.districtPreferences[rank]!;
      const isBoth = applicant.needsGroundFloor && applicant.needsScribe;
      const candidates = byDistrict.get(districtId) ?? [];
      for (const pool of candidates) {
        const allowSharedForSingle = isBoth || (spareShared.get(districtId) ?? 0) > 0;
        const seat = seatCategory(applicant, pool, allowSharedForSingle);
        if (!seat) continue;
        applicant.assigned = true;
        assignedCount++;
        if (isBoth) pendingBoth.set(districtId, Math.max(0, (pendingBoth.get(districtId) ?? 0) - 1));
        else if (seat.category === "BOTH") spareShared.set(districtId, Math.max(0, (spareShared.get(districtId) ?? 0) - 1));
        const assignment = { applicationId: applicant.applicationId, centreShiftId: pool.centreShiftId, seatNumber: seat.seatNumber, preferenceRank: rank + 1, accessibilityCategory: seat.category };
        outputHash.update(`${assignment.applicationId}|${assignment.centreShiftId}|${assignment.seatNumber}|${assignment.preferenceRank}|${assignment.accessibilityCategory}\n`);
        batch.push(assignment);
        if (batch.length >= batchSize) await deliver();
        break;
      }
    }
  }
  await deliver();
  return { algorithmVersion: "preference-time-access-v1", inputHash: inputHashValue, outputHash: outputHash.digest("hex"), eligibleCount: applicants.length, assignedCount, unassignedCount: applicants.length - assignedCount };
}




