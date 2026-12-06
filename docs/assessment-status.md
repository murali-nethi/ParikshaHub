# Assessment status and remaining work

Reviewed: 2026-12-06. Source: the supplied full-stack take-home assessment and the existing repository. Step 3 admission architecture and the five mandatory scenario behaviors have now been implemented and tested; see [architecture evidence](service-architecture.md) and [mandatory scenario evidence and limits](mandatory-scenarios.md). This document is not the required solution document.

## Status rules and scope

- **Verified (bounded):** code and historical tests support the specific behavior and fixture described. This does not imply full assessment completion.
- **Partial:** relevant implementation or tests exist, but scenario requirements or acceptance evidence remain incomplete.
- **Pending:** no complete implementation and acceptance test were identified; related building blocks may exist.
- **Excluded:** deployment and public live URL, explicitly waived by the user.

No overall completion percentage is assigned. A test file, successful build or checked implementation task is not proof of the complete scenario. Minimum-priority scenarios are 1, 2, 4, 7 and 10. Strong-level additions are 3, 5, 9, 11, 12, 13 and 16; outstanding additions include 14, 15, 17 and 18. Other scenario rows remain tracked for complete coverage.

## All 18 scenarios

| Scenario | Status | Existing evidence | Work or evidence still required |
| --- | --- | --- | --- |
| 1. Payment timeout and duplicate/late success | Verified (bounded) | Fresh HTTP/database tests cover timeout, twelve racing duplicates, late success, monotonic PAID status, one charge/event and rollback; Step 3 verifies broker integration. | The general runner against an existing live stack remains separate work. |
| 2. Deterministic allocation for 900,000 applicants | Verified (persisted allocation) | `scenario2.persisted.test.ts` passed twice through the real API with 900,000 database applicants and 2.7 million preferences; equal hashes, unique seats and capacity/accessibility checks. Small concurrency and pure-algorithm tests also passed. | Asynchronous allocation/backpressure and full container reproducibility remain architecture gaps. Population setup bypasses the application/payment path for this allocation fixture. |
| 3. Cancellation of a 900-seat centre | Pending | Allocation and card primitives exist. | Targeted relocation without disturbing others; invalidate/reissue affected cards and notify once. |
| 4. Generate 900,000 cards and kill a worker | Partial (scale remains) | Actual worker process killed after two commits and a third object upload; replacement completed 104 PDFs across two batches, preserved hashes and passed signed-download checks. | Full 900,000-PDF generation/kill run is not yet verified. |
| 5. Photo change and urgent card replacement | Pending | Candidate photo version updates exist in `services/candidate-service/src/app.ts`. | Trigger targeted regeneration, prioritize it over bulk work and invalidate the replaced card/QR. |
| 6. Downloads during generation | Partial | Candidate card status/download endpoints and signed object downloads exist. | Concurrent download/status test during generation with thousands of candidates and clear pending behavior. |
| 7. Interrupted scanning upload and duplicate batches | Verified (bounded) | Actual mid-body HTTP disconnect, no partial chunk commit, six concurrent chunk replays, cross-hub resume, duplicate batches, checksum conflicts and review decisions passed. | General seeded live runner and independent ingestion worker remain separate work. |
| 8. 3,000 unreadable sheets | Partial | Manual review routes in `services/exam-service/src/answerSheets.ts`. | Bulk unreadable-sheet scenario, explicit review/finality policy and proof unrelated scoring can proceed safely. |
| 9. 12,000 paid objections and refunds | Pending | Payment simulator and answer-key revision primitives exist. | Per-question objection fees, decisions and exactly-once upheld refunds with duplicate/retry tests. |
| 10. Three changed answers and one dropped question | Verified (bounded) | Four sheets across two distinct papers; pinned shift keys, three answer changes/drop, saved normalization parameters, independent formula checks, multiple accepted answers, zero variance, original-score preservation and correct exported key versions passed. | General live runner and final/provisional publication governance remain separate work. |
| 11. Scoring worker dies during 300,000-sheet rescore | Pending | `workers/scoring/src/worker.ts` has cursors and leases. | External process-kill recovery at required scale with no omissions/double scores; leases alone do not prove this. |
| 12. Scheduled results at peak with scoring stopped | Partial | `workers/notifications/tests/phase7.test.ts` exercises small scheduled publication/projection fixtures. | Finality gate, atomic activation of complete projection, exact release boundary, scoring-off lookup and 2 million lookups/hour load evidence. |
| 13. 900,000 notifications with silent loss | Partial | Phase 7 fixtures cover provider idempotency, retries and dead-letter routing. | SMS 100/sec cap, 2% silent loss, delayed WhatsApp receipts, fallback and at least one confirmed delivery without duplicate channel delivery. |
| 14. Correct wrong normalization and notify departments | Pending | Rescoring and basic department simulator exist. | Numbered normalization/result revisions, signed post-specific department updates and one-day outage recovery. |
| 15. Late/out-of-order attendance | Pending | Sheet ingestion exists. | Attendance ingestion/version ordering; flag absent-candidate sheets and exclude them from scoring according to policy. |
| 16. Corrupt image isolation | Partial | Upload checksum rejection and manual review primitives exist. | Processing-time corruption scenario, quarantine, notification and proof unrelated work is not blocked. |
| 17. Old and new event schemas coexist | Pending | Events/outbox exist. | Explicit event contract versions, compatibility handling and mixed-version consumer tests. |
| 18. Rebuild deleted merit view | Pending | Result projection and scoring records exist. | Supported history replay/rebuild command and identical ranking/revision assertions after deletion. |

## Cross-cutting gaps to complete

- [x] Containerize application services, workers and simulator-facing HTTP routes with migrations/demo seeding and a Compose startup command. Docker build and local startup health checks have passed; independent document-worker scaling also passed. A separate test/load-tool container still remains.
- [x] Establish three meaningful domain services with owned data: candidate, eligibility and exam. The health-only gateway is not counted. Three worker packages remain; full worker recovery evidence is still incomplete.
- [x] Publish candidate payment/application outbox events and consume them idempotently through eligibility into exam. Step 3 integration verifies the paid flow; manual import is disabled by default. Fee-waiver admission is separate pending work.
- [ ] Complete bulk allocation/ingestion queues, urgent priority and backpressure. Document actual Redis use or its justified role rather than counting a running container as a feature.
- [x] Implement per-shift paper/key versions and saved normalization snapshots with sheet/key/run/result lineage; mandatory scenario 10 passed.
- [ ] Complete finality/review policy and provisional/final publication governance.
- [ ] Stage complete result projections before atomic scheduled activation; reject stale publication events and preserve numbered corrections. Make result, card and QR reads independent and rebuildable where required.
- [ ] Complete delivery receipts, provider rate limits, fallback and signed department/post-specific messages.
- [x] Add server-enforced demo staff authentication and role checks for candidate/exam role-specific endpoints. Shared-key compatibility remains only for internal/legacy worker routes. Correlation IDs and remaining route boundaries are still incomplete.
- [ ] Build selectable live scenarios with deterministic seeds, controlled clock/faults, randomized action sequences, real worker termination tests and result-read load tests.
- [ ] Complete README, `docs/solution.md`, `docs/openapi.yaml`, `docs/events.md` and `docs/operations.md`; provide meaningful Git history, public repository, demo credentials and a walkthrough of at most three minutes. Public hosting is excluded. Repository publication and submission remain separate user actions, not authorized by this documentation edit.

## Assumptions and limitations

1. Only deployment/public live URL is waived. Local Docker reproducibility and the other assessment deliverables remain required.
2. District 01–30 are synthetic placeholders because district names were not specified. Demo data must not contain real personal information or secrets.
3. Fresh mandatory-scenario, build/typecheck and allocation property results are recorded in the linked report; unrelated historical scenarios are not re-certified.
4. Allocation now has both the older pure-algorithm benchmark and a successful 900,000-applicant persisted HTTP test. The latter took 59.689 and 72.613 seconds for its two allocation passes; these are local observations.
5. Card recovery now uses an actual external kill on 104 PDFs, including upload-before-commit recovery. Full 900,000-PDF testing and scoring-worker crash recovery remain unverified.
6. New keys support distinct shift papers and runs save key manifests and normalization version/statistics. Legacy common keys remain for compatibility; explicit provisional/final governance is pending.
7. Publication currently copies pages into a candidate-owned projection. Independent storage alone does not establish complete simultaneous release, latest-final-key enforcement or protection against stale revisions.
8. Provider HTTP success is not confirmed delivery. Notification retries/DLQ do not establish silent-loss detection, fallback, throughput or no duplicate delivery.
9. `scripts/test-mandatory.mjs` selects mandatory scenarios and persisted allocation size against disposable infrastructure resources. It is not a driver against an already-running full stack. Allocation property tests randomize layouts, not sequences of system actions.
10. Manual review completion/finality, fee-waiver approval and tie/zero-standard-deviation edge policies must be explicitly documented and tested; implementation defaults must not be presented as assessment facts.
11. The repository was initialized but had no commits at review time. Step 3 implementation does not establish submission readiness.

## Historical evidence entry points

- [Payment fixtures](../services/candidate-service/tests/scenario1.test.ts)
- [Allocation fixtures and benchmark](../services/exam-service/tests/scenario2.test.ts)
- [Static randomized allocation invariants](../services/exam-service/tests/allocation.property.test.ts)
- [Card failure/recovery fixture](../workers/documents/tests/scenario4.test.ts)
- [Upload fixtures](../services/exam-service/tests/scenario7.test.ts)
- [Scoring revision fixtures](../services/exam-service/tests/scenario10.test.ts)
- [Publication and notification fixtures](../workers/notifications/tests/phase7.test.ts)
- [Sequential test-suite script](../scripts/run-scenarios.mjs)

For each future completion, record the exact command, date, seed/scale, outcome and remaining limitations. Check a scenario off only when its acceptance requirements are supported by that evidence.
