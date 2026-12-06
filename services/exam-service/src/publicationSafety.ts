import type { Prisma } from "../generated/prisma/client.js";

export async function validatePublication(tx: Prisma.TransactionClient, runId: string) {
  const run = await tx.scoringRun.findUnique({ where: { id: runId } });
  const reject = (message: string): never => { throw Object.assign(new Error(message), { status: 409 }); };
  if (!run || run.status !== "COMPLETED" || !run.completedAt || run.processedSheets !== run.totalSheets || !run.totalSheets || !run.normalization) return reject("Scoring is incomplete or lacks a normalization snapshot.");
  const normalization = run.normalization as { version?: string; overall?: { n?: number } };
  if (normalization.version !== run.normalizationVersion || normalization.overall?.n !== run.totalSheets) return reject("Normalization snapshot does not match the scoring cohort.");
  // Stabilize the input inventory while checking and committing the publication decision.
  await tx.$executeRawUnsafe('LOCK TABLE "AnswerSheet", "SeatAssignment", "AnswerSheetUpload", "AnswerSheetReview", "ScoreResult" IN SHARE MODE');
  const manifest = run.keyManifest as Record<string, string> | null;
  if (!manifest || !Object.keys(manifest).length) return reject("Scoring run has no pinned shift keys.");
  const keys = await tx.answerKeyVersion.findMany({ where: { examCode: run.examCode, status: "PUBLISHED" } });
  for (const [shift, id] of Object.entries(manifest)) {
    const current = keys.find(k => k.shiftId === shift) ?? (!keys.some(k => k.shiftId !== "*") ? keys.find(k => k.shiftId === "*") : undefined);
    if (!current || current.id !== id || !current.isFinal) return reject("Scoring must use the current final key for every shift.");
  }
  const [seats, sheets, scores, openReview, unfinishedUploads] = await Promise.all([
    tx.seatAssignment.count({ where: { examCode: run.examCode } }),
    tx.answerSheet.count({ where: { examCode: run.examCode, status: { in: ["INGESTED", "ACCEPTED"] } } }),
    tx.scoreResult.count({ where: { scoringRunId: runId } }),
    tx.answerSheetReview.count({ where: { status: "OPEN", upload: { examCode: run.examCode } } }),
    tx.answerSheetUpload.count({ where: { examCode: run.examCode, status: { in: ["UPLOADING", "FINALIZING", "FAILED"] } } }),
  ]);
  if (seats !== run.totalSheets || sheets !== run.totalSheets || scores !== run.totalSheets || openReview || unfinishedUploads) return reject("All assigned candidates need accepted, fully scored sheets; pending scans/reviews block publication.");
  const [invalid] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) n FROM "ScoreResult" r
    LEFT JOIN "AnswerSheet" s ON s.id=r."answerSheetId" AND s."applicationId"=r."applicationId" AND s."examCode"=r."examCode"
    LEFT JOIN "SeatAssignment" a ON a."applicationId"=r."applicationId" AND a."examCode"=r."examCode"
    LEFT JOIN "CentreShift" c ON c.id=a."centreShiftId"
    WHERE r."scoringRunId"=${runId}::uuid AND (s.id IS NULL OR s.status NOT IN ('INGESTED','ACCEPTED') OR c."shiftId" IS DISTINCT FROM r."shiftId" OR r."normalizedMarks" IS NULL OR r."meritRank" IS NULL OR r."meritRank"<1 OR r."meritRank">${run.totalSheets} OR (${JSON.stringify(manifest)}::jsonb->>r."shiftId") IS DISTINCT FROM r."keyVersionId"::text)`;
  const ranks = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(DISTINCT "meritRank") n FROM "ScoreResult" WHERE "scoringRunId"=${runId}::uuid`;
  if (Number(invalid?.n) || Number(ranks[0]?.n) !== run.totalSheets) return reject("Scored cohort, ranks or pinned keys are inconsistent.");
  const newer = await tx.scoringRun.count({ where: { examCode: run.examCode, createdAt: { gt: run.createdAt }, status: { not: "FAILED" } } });
  if (newer) return reject("A newer scoring run exists; publish its completed results.");
  return run;
}
