import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.EXAM_DATABASE_URL, max: 10 });
export const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

