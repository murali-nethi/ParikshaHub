# Examination service (Phase 3)

Owns centre and shift capacity, candidate allocation snapshots, accessibility inventory and seat assignments. It reads no candidate-service tables. Candidate/payment services provide a financially cleared application snapshot to `POST /internal/applicants/batch` using the operator key.

## Local setup

Start root Compose services, create/use `services/exam-service/.env`, then run from this folder:

```powershell
npm run db:generate
npm run db:migrate
npm run db:seed
npm run dev
```

The exam database is separate (`parikshahub_exam`). Root Compose creates it on a fresh PostgreSQL volume from `infra/postgres/init/01-create-exam-database.sql`. It was also created directly in the existing local database volume.

The demo seed includes 30 placeholder districts, 450 placeholder centres, three shifts over two days, and 1,350 per-centre/per-shift inventories. Default capacities are 750 seats, 56 ground-floor seats, 32 scribe-capable seats and 24 seats supporting both needs. These are demo assumptions within the assessment's 200–1,200 seats per centre per shift; adjust `SEED_*` before seeding for a different layout. Re-running the demo seed updates its seeded inventory values.

## Routes

- `POST /internal/applicants/batch` — operator-only, up to 5,000 financially cleared application snapshots; retries ignore duplicates.
- `POST /allocations/run` — operator-only; pass `{ "examCode": "SRE-2026" }`.
- `GET /allocations/:runId` — operator-only run summary.
- `GET /health` — service and database readiness.

Send `x-exam-operator-key` matching `EXAM_OPERATOR_KEY`. Allocation is serialized per exam in one database transaction, writes assignments in batches, and records input/output SHA-256 hashes. Unique constraints protect one assignment per application and one occupant per centre-shift seat. Shared ground-floor/scribe seats are reserved for candidates who need both.

## Verification

```powershell
npm run typecheck
npm run build
npm test
```

The Scenario 2 tests include a live database/API run (200 seats with a 201-person load, accessibility categories, retried import and concurrent identical re-runs) plus a deterministic 900,000-applicant invariant run.
# Answer-sheet scanning simulator

Start the exam service and use an admit-card QR token to simulate a scan hub. The simulator records the scan ID, posts missing chunks only, and can be rerun with the same hub/scan IDs to resume an interrupted upload:

```powershell
npm run simulate:scan -- HUB-01 BATCH-2026-0001 1 500 SCAN-2026-0001 '<qr-token-or-verification-url>' .\answer-sheet.pdf .\answers.json
```

Upload API routes require `x-exam-operator-key`. `POST /internal/scanning-hub/batches` creates or replays a stable batch manifest. Each `POST /internal/scanning-hub/uploads` registers an indexed sheet within that batch, `GET /internal/scanning-hub/uploads/:uploadId` returns missing chunk numbers, `PUT /internal/scanning-hub/uploads/:uploadId/chunks/:partNumber` stores a repeat-safe chunk, and `POST /internal/scanning-hub/uploads/:uploadId/complete` validates and ingests the complete scan. A second hub reusing the batch ID and item indexes attaches to the persisted sessions. One verified answer sheet is accepted per application. Exact re-scans are marked `DUPLICATE`; a conflicting sheet or invalid QR enters the manual review queue at `GET /internal/answer-sheets/reviews`.

The optional `answers.json` sidecar is the scan hub's simulated OMR read: a 150-element array of selected options or `null` for blank answers. Uploads without a complete read can be ingested but are not eligible for scoring until the scan is re-read or manually reviewed.

Reviewers can reject a flagged scan, or accept it after matching the candidate and scan against a READY admit card with `POST /internal/answer-sheets/reviews/:reviewId/decision`.
