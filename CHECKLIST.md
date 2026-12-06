# ParikshaHub Development Checklist

**Assessment completion: not yet verified.** The previous 53/61 (86.9%) measured implementation tasks and overstated assessment coverage; it is withdrawn.

Checked items represent bounded implementation or historical verification, not full assessment acceptance. Unchecked items may be partially implemented. See [assessment status and all 18 scenarios](docs/assessment-status.md) for evidence, limitations and remaining work. Fresh Step 3 checks are recorded separately from historical phase results.

## Assessment correction work

- [x] Step 1: correct checklist claims, map all 18 scenarios to evidence, and document assumptions and limitations.
- [x] Step 3: working paid-application service/event architecture — three domain services, owned databases, transactional outbox/inbox, duplicate/order handling and bounded retry/DLQ integration tests. See [evidence and limits](docs/service-architecture.md).
- [x] Steps 4–7: implement and test the five mandatory scenario behaviors. All five scenario groups passed on 2026-12-06; allocation used 900,000 persisted applicants and actual worker-kill recovery used 104 PDFs. See [commands, evidence and remaining scale limits](docs/mandatory-scenarios.md).
- [ ] Complete the remaining assessment gaps described in the status document and verify them before checking them off.

Deployment and a public live URL are excluded by user instruction. Local Docker execution, documentation and other submission requirements remain in scope.

## Phase 1 - Development environment (container stack implemented and locally verified)

- [x] Open ParikshaHub in VS Code
- [x] Verify Node.js, npm, Git and Docker
- [x] Initialize Git repository
- [x] Create project folder structure
- [x] Configure Docker Compose
- [x] Set up PostgreSQL, Redis, RabbitMQ and MinIO
- [x] Initialize three backend microservices
- [x] Initialize React + Vite frontend

## Phase 2 - Application and payment (partial assessment coverage)

- [x] Design database schema and migrations
- [x] Implement registration and login
- [x] Implement candidate application and district preferences
- [x] Build payment gateway simulator
- [x] Handle duplicate callbacks and payment timeouts
- [x] Verify scenario 1 through isolated HTTP/database tests: timeout, twelve racing duplicate callbacks, delayed success, reordered status queries, one charge and one confirmation event.

## Phase 3 - Centre allocation (partial assessment coverage)

- [x] Create districts, centres, shifts and seats
- [x] Implement accessibility requirements
- [x] Implement deterministic allocation algorithm
- [x] Prevent duplicate assignments and overbooking
- [x] Verify scenario 2 with 900,000 persisted applicants through two real allocation API calls; hashes, capacity, uniqueness and accessibility checks passed.

## Phase 4 - Admit cards (partial assessment coverage)

- [x] Implement background job queues
- [x] Generate PDF admit cards with QR codes
- [x] Store admit cards in MinIO
- [x] Verify external worker process termination and recovery with 104 cards, including a PDF stored before its database commit.
- [x] Implement admit card status and download
- [ ] Fully verify scenario 4 at the required population and with an actual worker kill/restart.

## Phase 5 - Answer sheet ingestion (partial assessment coverage)

- [x] Build scanning hub simulator
- [x] Implement resumable uploads
- [x] Prevent duplicate sheet ingestion
- [x] Implement manual review queue
- [x] Verify scenario 7 with a real interrupted HTTP body, concurrent chunk replays, cross-hub resume, duplicate batches and review decisions in isolated infrastructure.

## Phase 6 - Scoring and evaluation (partial assessment coverage)

- [x] Implement versioned answer keys for distinct shift papers and pin each run's key manifest.
- [ ] Complete explicit provisional/final key governance.
- [x] Implement raw marks calculation
- [x] Implement revised keys and re-scoring
- [x] Persist normalization version, policy, population counts and statistics per run; preserve previous scores and revision lineage.
- [x] Generate merit list and mark-change explanations
- [x] Verify scenario 10 with distinct shift papers, three answer changes, one dropped question, multiple accepted answers, zero variance, immutable prior results and per-candidate explanations (four-sheet fixture).

## Phase 7 - Results and notifications (partial assessment coverage)

- [ ] Complete scheduled publication with finality checks and atomic cohort visibility.
- [ ] Complete independent result read model with revision ordering and rebuild support; a candidate-owned projection exists.
- [x] Build SMS and WhatsApp simulators
- [x] Build department endpoint simulator
- [ ] Complete notification delivery guarantees including rate limiting, receipts, silent-loss fallback and deduplication; basic retry/DLQ tests exist.

## Phase 8 - Frontend (pages exist; complete role workflows pending)

- [x] Login and registration pages
- [x] Candidate dashboard
- [x] Application and payment pages
- [x] Admit card page
- [x] Results page
- [ ] Complete all admin and role workflows; demo staff JWT sessions and server role checks are implemented, while remaining legacy worker/internal routes still need separate service identity.

## Phase 9 - Testing and reliability (partial assessment coverage)

- [x] Verify transactional outbox and event deduplication across the paid-application-to-exam workflow (Step 3 bounded integration evidence).
- [ ] Verify retries and dead-letter queues across required workflows; notification retry/DLQ fixtures exist.
- [x] Add a selectable isolated mandatory-scenario runner and saved verification reports.
- [ ] Implement a live scenario runner against an already-running stack with seed and fault controls.
- [ ] Implement randomized action-sequence invariant tests; current property tests randomize static allocation layouts.
- [ ] Perform result lookup load testing; allocation benchmarking does not establish result-read throughput.
- [ ] Verify additional strong-level scenarios; supporting primitives alone do not establish scenario completion.

## Phase 10 - Documentation and submission (pending; deployment excluded)

- [ ] Complete README.md
- [ ] Complete solution.md
- [ ] Complete openapi.yaml
- [ ] Complete events.md
- [ ] Complete operations.md
- [ ] Push public GitHub repository
- [ ] Record three-minute walkthrough
- [ ] Verify links and submit assessment

## Historical implementation and verification notes

These notes preserve earlier results. Scope limitations and current acceptance status in the assessment status document take precedence over broad phase labels below.

- Deployment is out of scope for the assessment. Phase 10 now tracks documentation and assessment submission only; no hosting or deployment setup is included.
- VS Code opened the ParikshaHub folder successfully.
- Verified Node.js v22.13.1, npm 10.9.2, Git 2.56.0, Docker CLI 29.10.1, and Docker Compose v5.8.1.
- The React/Vite starter and all three Express/TypeScript services build and pass TypeScript checks. Their `/health` endpoints each returned HTTP 200.
- Docker Compose configuration passed `docker compose config --quiet`; during Phase 1 verification all four infrastructure containers were running. PostgreSQL and Redis reported healthy, MinIO reported healthy and its live endpoint returned HTTP 200, and RabbitMQ diagnostics returned “Ping succeeded.”
- Three backend services and the documents, scoring, and notifications workers are implemented in separate workspace packages; candidate applications and payment simulation live in candidate-service.
- Phase 2 requirements were mapped from the assessment PDF: ₹500 fee, three distinct district preferences, and Scenario 1 timeout/duplicate/delayed callback behavior. District names are not specified, so the local seed uses District 01–30 placeholders.
- Phase 4 uses durable PostgreSQL generation runs and 100-card batches with RabbitMQ delivery, leased card work, versioned PDFs and QR verification in MinIO. The Scenario 4 integration test injected a worker crash halfway through a four-card batch, recovered all cards without duplicates, verified PDF hashes, and fetched a signed candidate download. The batch test is scaled down; the generation path groups the full assigned population in the database.
- Phase 4 verification passed: `npm run typecheck`, `npm run build`, the Scenario 4 worker integration test, and the Phase 3 database/900,000-applicant regression tests.
- Phase 5 adds a scanning-hub CLI, stable batch manifests and indexed items, verified QR and checksum ingestion, resumable checksum-verified chunks, one accepted answer sheet per application, and an operator review queue for invalid QR/conflicting scans. Scenario 7 passed against PostgreSQL and MinIO: a second hub resumed a half-uploaded two-sheet batch, replayed the same batch twice without extra ingestion, and the test also checked chunk conflicts, duplicate sheets and manual review decisions.
- Phase 5 verification passed: Prisma migration status is up to date; workspace typechecks and builds pass; scanner/test TypeScript checks pass; `npm run test:scenario7` passes.
- Phase 6 adds versioned draft/published answer keys with question-level revision reasons, +1/−0.25/0 scoring, +1 dropped-question awards, revision re-scoring, per-shift normalization, deterministic merit ranks and candidate mark-change explanations. A durable RabbitMQ scoring worker persists batch cursors and leases for recovery.
- Phase 6 verification passed: exam and scoring-worker TypeScript checks passed; Prisma reports all eight migrations up to date; `npm run test:scenario10` passed against PostgreSQL and RabbitMQ, covering a three-answer correction, one dropped question, complete re-scoring, normalized scores, DOB tie-breaks, merit listing and explanations.
- Phase 7 adds scheduled publication with an exam-service transactional outbox, RabbitMQ event delivery, a candidate-service-owned results read model, authenticated candidate result endpoints, SMS/WhatsApp simulators, and a department results endpoint simulator. Projection is paged and resumable; notification jobs use idempotency keys, leases, exponential retries and dead-letter routing.
- Phase 7 verification passed: both Prisma databases report all migrations up to date; the complete workspace typecheck/build passed; `npm run test:phase7` passed against PostgreSQL and RabbitMQ, verifying scheduled result projection, candidate ownership, both notification channels, department delivery, transient retry, and duplicate event/provider handling.
- Phase 8 adds candidate login/registration, dashboard, application and payment flows, admit cards, results, and role-specific staff workspaces wired to the existing services.
- Phase 8 verification passed: workspace TypeScript checks and app build; browser smoke check confirmed the sign-in and registration screens render; existing Scenario 1 payment and Phase 7 result-publication tests passed.
- Phase 9 adds the npm run test:scenarios command, which runs the payment/outbox, 900,000-applicant allocation, answer-sheet replay, answer-key revision/scoring, admit-card recovery, and result-notification scenarios sequentially. Seeded allocation invariant checks cover 32 reproducible randomized layouts.
- Phase 9 historical verification passed: workspace typecheck/build and the sequential test-suite script, including static randomized allocation layouts, outbox rollback/idempotency, notification retry/DLQ, injected admit-card worker failure and an in-memory 900,000-applicant allocation benchmark. Approximately 4.7 seconds covered the benchmark subtest containing both allocation passes, not each pass. These results do not establish live scenario execution, actual process-kill recovery, or result lookup throughput.
