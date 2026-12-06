import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.EXAM_DATABASE_URL, max: 5 });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
const examCode = "SRE-2026";

try {
  await prisma.$transaction(async (tx) => {
    await tx.district.createMany({ data: Array.from({ length: 30 }, (_, index) => ({ id: `D${String(index + 1).padStart(2, "0")}`, name: `District ${String(index + 1).padStart(2, "0")}` })), skipDuplicates: true });
    await tx.examShift.createMany({ data: Array.from({ length: 3 }, (_, index) => ({ id: `${examCode}-DAY${index < 2 ? 1 : 2}-SHIFT${index < 2 ? index + 1 : 1}`, examCode, dayNumber: index < 2 ? 1 : 2, shiftNumber: index < 2 ? index + 1 : 1 })), skipDuplicates: true });
    const centres = Array.from({ length: 450 }, (_, index) => ({ code: `CTR-${String(index + 1).padStart(3, "0")}`, name: `Examination Centre ${String(index + 1).padStart(3, "0")}`, districtId: `D${String((index % 30) + 1).padStart(2, "0")}` }));
    await tx.centre.createMany({ data: centres, skipDuplicates: true });
    const persistedCentres = await tx.centre.findMany({ where: { code: { in: centres.map((centre) => centre.code) } }, select: { id: true, code: true } });
    const shifts = await tx.examShift.findMany({ where: { examCode }, select: { id: true } });
    const totalSeats = Number(process.env.SEED_SEATS_PER_SHIFT ?? 750);
    const groundFloorSeats = Number(process.env.SEED_GROUND_FLOOR_SEATS ?? 56);
    const scribeSeats = Number(process.env.SEED_SCRIBE_SEATS ?? 32);
    const sharedAccessibleSeats = Number(process.env.SEED_SHARED_ACCESSIBLE_SEATS ?? 24);
    await tx.centreShift.createMany({ data: persistedCentres.flatMap((centre) => shifts.map((shift) => ({ centreId: centre.id, shiftId: shift.id, totalSeats, groundFloorSeats, scribeSeats, sharedAccessibleSeats }))), skipDuplicates: true });
    await tx.centreShift.updateMany({ where: { centreId: { in: persistedCentres.map((centre) => centre.id) }, shiftId: { in: shifts.map((shift) => shift.id) } }, data: { totalSeats, groundFloorSeats, scribeSeats, sharedAccessibleSeats } });
  }, { timeout: 120_000, maxWait: 30_000 });
  console.log("Seeded 30 districts, 450 centres, 3 shifts and 1,350 per-shift seat inventories (750 seats each by default). Change SEED_* values and rerun this demo seeder to model another layout.");
} finally {
  await prisma.$disconnect();
  await pool.end();
}






