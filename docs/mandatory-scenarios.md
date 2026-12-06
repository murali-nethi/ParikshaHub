# Mandatory scenarios: implementation and verification

This work covers scenarios 1, 2, 4, 7 and 10. Deployment remains excluded. The selectable runner uses disposable databases and broker queues so tests do not import fixtures into the running development application.

## Run the checks

With PostgreSQL, RabbitMQ and MinIO running and the service environment files configured:

```powershell
npm run db:generate --workspaces --if-present
npm run test:mandatory
```

The default run includes the five scenarios, a 2,000-applicant persisted allocation fixture and a separate 900,000-applicant algorithm benchmark. To run the full persisted allocation test with all five scenarios:

```powershell
npm run test:mandatory -- '--scenario=1,2,4,7,10' --applicants=900000
```

For an individual check, use `npm run test:mandatory -- --scenario=10`. IDs are limited to 1, 2, 4, 7 and 10. Fixtures use unique resource names; scenario 2's population, preference order and accessibility flags are deterministic within each fixture. The runner creates and drops only its own databases/queues/object bucket. Local database credentials must permit creating temporary test databases; `ARCH_TEST_ADMIN_URL` can supply a separate connection without putting credentials in code.

`docs/verification/mandatory-latest.json` records outcomes and duration. Subsequent runs also save a uniquely named report. A failed or partial run must not be represented as a pass for all five scenarios.

## Scenario 1: payment callbacks

Callback processing locks the payment row before reading status. This avoids a stale PENDING response when simultaneous duplicates wait for the successful callback. Payment, application state and the confirmation outbox entry commit atomically. A receipt cannot be reused for another payment, and the successful gateway charge must match the payment amount.

The integration test exercises a checkout timeout, twelve concurrent copies of a delayed success callback, repeated checkout, another delayed callback with a new provider ID, and reordered PENDING/FAILED status queries. It asserts one charge, one confirmation event and monotonic PAID state. The existing forced-outbox-failure assertion verifies rollback. Step 3 separately verifies broker delivery into exam eligibility.

## Scenario 2: allocation

The allocator orders by district preference, submission time and application ID, with stable shift/centre/seat order. It validates duplicate inventories, integer capacities and accessible-seat overlap before assigning. Database uniqueness prevents duplicate applicants or seat numbers. An exam-level lock serializes admission and allocation; replacement of assignments and recording the allocation run are atomic.

The API now fetches only the fields used by allocation and writes results in bounded SQL batches. This avoids materializing full candidate profiles and millions of nested preference objects. The persisted fixture creates 30-district preferences against 450 centres and three shifts, calls the real HTTP allocation endpoint twice, compares input/output hashes, and checks persisted uniqueness, capacity and accessibility. The small existing fixture also exercises concurrent reruns and capacity exhaustion. Seeded property tests exercise multiple layouts.

Allocation remains request-driven and uses memory proportional to applicant count. A dedicated asynchronous allocation worker and backpressure remain separate architecture work.

## Scenario 4: kill a PDF worker

The test launches a separate Node worker process, waits until two cards are committed and a third PDF is stored but not committed, then forcibly kills that process. It does not gracefully release leases or explicitly requeue its delivery. A replacement worker recovers through RabbitMQ redelivery and lease expiry.

The fixture contains **104 cards across two batches**. Assertions check completion, unique application/object identities, every PDF's checksum, unchanged committed PDFs, byte-for-byte recovery of the uploaded-but-uncommitted PDF, and an authenticated signed download.

Recovery fixes include retaining work while another lease is active, redispatching expired jobs, checking ownership before commits, serializing the final batch-completion count, and renewing active card leases with the job heartbeat. PDF metadata is deterministic. Conditional object creation prevents a stale worker from overwriting an existing card version; retries validate and reuse the same bytes.

This establishes process-kill recovery on the stated fixture. Generating 900,000 real PDFs has **not** been verified by this run.

## Scenario 7: interrupted uploads

The test opens an HTTP upload, sends only part of the declared body and destroys the connection. No partial chunk is committed. It then uploads valid chunks, repeats them concurrently, resumes the stored batch item through another hub, completes ingestion and replays the batch. Conflicting bytes remain rejected or routed to review rather than replacing an accepted sheet. Existing review acceptance/rejection checks remain.

Chunk manifests and checksums are durable; unique upload/part and application constraints prevent duplicate storage records and accepted sheets. Finalization is still handled by the service's leased request path; a separate ingestion worker remains future work.

## Scenario 10: shift papers and re-scoring

`POST /internal/answer-keys` accepts `shiftId`. Versions are unique per exam and shift. Publication retires only that shift's preceding key. Once an exam uses shift-specific papers, each scored shift must have a published key; no implicit common-key fallback fills a missing shift. Legacy common keys (`shiftId: "*"`) are preserved for existing data and API compatibility.

A scoring run pins a `keyManifest` mapping shifts to immutable key IDs. Each score references the actual key used for that sheet. Revision scoring preserves earlier runs and compares awards against the candidate's previous key. Result exports also use each score's key version rather than one representative version for the run.

The run stores a normalization snapshot containing algorithm version `zscore-population-v1`, population counts, means and population standard deviations for each shift and the whole cohort, two-decimal rounding, and the explicit zero-variance policy (use overall mean). Normalized scores are calculated from this saved snapshot. Finalization rejects incomplete cohorts and verifies worker ownership. Mark-change explanations cover question changes, normalization changes and rank-only changes.

The test uses two different shift papers, revises three answers and drops one question in one paper, verifies every sheet is re-scored with its correct key, independently checks the normalization formula, verifies old results remain unchanged, tests multiple accepted answers and a zero-variance shift, and checks per-candidate key versions in result exports.

Final/provisional key governance, publication-wide finality gates and correction workflows beyond scenario 10 remain tracked separately in the assessment checklist.

## Verification status

The full persisted allocation check passed on 2026-12-06: 900,000 applicants, 2,700,000 preferences, two HTTP allocation passes, 900,000 unique assignments, no capacity/accessibility assertion failures, and identical input/output hashes. The first allocation took 59.689 seconds and the repeat took 72.613 seconds; fixture creation and verification brought that test to approximately 290 seconds. These are observations on this laptop, not throughput guarantees.

The combined command `node scripts/test-mandatory.mjs '--scenario=1,2,4,7,10' --applicants=900000` exited successfully on 2026-12-06. All five scenario groups passed, including the 104-PDF external-kill fixture and the distinct-paper re-scoring fixture. See the [saved combined report](verification/mandatory-latest.json).

`npm run build`, `npm run typecheck`, and `npm --workspace @parikshahub/exam-service run test:properties` also passed. The property suite covers 32 reproducible layouts plus invalid inventory rejection. The new additive migration was applied locally, and `/ready` returned HTTP 200 for candidate, exam and eligibility services after the changes.

Remaining assessment limits: the kill test did not generate 900,000 PDFs; allocation/ingestion remain request-driven; the runner starts isolated fixture servers rather than driving an existing full Docker stack. No deployment was added.
