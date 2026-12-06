import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

try {
  await prisma.district.createMany({
    data: Array.from({ length: 30 }, (_, index) => ({
      id: `D${String(index + 1).padStart(2, "0")}`,
      name: `District ${String(index + 1).padStart(2, "0")}`,
    })),
    skipDuplicates: true,
  });
  console.log("Seeded 30 districts.");
} finally {
  await prisma.$disconnect();
  await pool.end();
}
