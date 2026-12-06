# Solution

## Derived requirements and scope

The board needs a consistent chain from a single paid application to a seat, versioned admit card, accepted sheet, reproducible score and numbered published result. Failures must leave durable work that can be retried without repeating financial or candidate-visible effects. Public candidate endpoints must enforce ownership. Files belong in object storage; PostgreSQL owns metadata and decisions.

Priority was scenarios 1, 2, 4, 7 and 10, then publication correctness and repeatable verification. Deployment was explicitly removed by the user. The original brief's container-only startup, complete simulator behaviour and advanced scenarios remain independently assessable requirements; removing deployment does not make them implemented.

## Conflicts, assumptions and decisions

- **Correct versus exactly on time:** final-key and completeness checks run both when scheduling and when releasing. A candidate-service pointer activates only a fully copied revision after its release timestamp. If dependencies are slow, publication is late rather than incomplete. Exact-minute visibility at scale is not established.
- **Payment timeout versus payment failure:** timeout means unknown outcome. The simulator records one charge using a stable payment identity. Callback and status-query success converge; later pending/failed observations do not undo PAID. This does not prove behaviour of an external bank.
- **Fairness versus accessibility:** deterministic district preference and submission-time ordering operate within accessibility capacity constraints. Ground-floor/scribe overlap is explicit. Unassignable candidates are reported; the system cannot promise a seat if inventory is insufficient. Unique database constraints prevent duplicate assignments and seat occupancy.
- **Unreadable versus complete:** accepted sheets can be scored while manual review remains, but publication blocks until every assigned candidate has an accepted scored sheet and no pending scan/review remains. Absence/attendance exemptions are not implemented, making this policy deliberately conservative.
- **Different shift papers:** keys are versioned per shift. Once distinct keys exist, a common key cannot silently substitute for a missing shift key. Every run pins a key manifest and normalisation version/statistics.
- **Zero standard deviation:** the scoring implementation uses the overall mean for a zero-variance shift instead of dividing by zero. Population statistics, not sample statistics, are used. Formula: `(raw - shiftMean) / shiftStdDev * overallStdDev + overallMean`, rounded to two decimals. Merit order is normalised marks descending, wrong answers ascending, earlier DOB, then application ID for deterministic final ties.
- **Missing reference data:** districts and centres are synthetic. Default seed: 30 districts, 450 centres, three shifts over two days, 750 seats per centre/shift, with separate accessibility capacities. Seed settings are assumptions, not actual board inventory.
- **Notifications:** simulator receipt deduplication is verified; a vendor accepting a request is not evidence of human receipt. Silent-drop detection, rate-limited cross-channel fallback and a universal delivery guarantee remain gaps.

## Architecture

```mermaid
flowchart LR
  Web[React / Vite] --> C[Candidate service]
  Web --> X[Exam service]
  C --> CDB[(Candidate DB)]
  CDB -->|Transactional outbox| R[RabbitMQ]
  R -->|ApplicationSubmitted / PaymentConfirmed| E[Eligibility service]
  E --> EDB[(Eligibility DB / inbox / outbox)]
  EDB -->|ApplicantEligible| R
  R --> X
  X --> XDB[(Exam DB)]
  XDB -->|Polled durable jobs| R
  R --> D[Document worker]
  R --> S[Scoring worker]
  R --> N[Notification worker]
  D -->|Operator HTTP| X
  D --> M[(MinIO)]
  S -->|Owns exam-domain jobs| XDB
  N -->|Publication pages / delivery leases| C
  N -->|Publication outbox HTTP| X
  X --> M
  C --> M
```

The three domain services use separate databases. No domain service reads another service's database. The scoring worker belongs to the exam domain and uses its database; documents and notifications use operator HTTP APIs. The optional gateway is not counted as a domain service. Redis is provisioned but unused; current result queries use PostgreSQL directly.

| Boundary | Owned state | Reason |
| --- | --- | --- |
| Candidate | accounts, applications, payment ledger, admission outbox, result projections/releases, delivery jobs/receipts | Authentication, financial facts and independent candidate-facing results |
| Eligibility | application/payment facts, inbox, eligibility decision/outbox | Out-of-order admission join and one immutable paid-fee decision |
| Exam | applicants, seats, cards/jobs, scan manifests/reviews, keys, scores, publication/outbox | Exam correctness and traceability under a single domain's transactions |
| Documents | queue consumer; card ownership/checkpoints remain in exam | Slow PDF work scales separately |
| Scoring | queue consumer using exam DB leases and batch checkpoints | Re-scoring and normalisation independent of HTTP latency |
| Notifications | result projection and delivery queue consumer | Back-pressure, retries and independent result reads |

## Decision records

1. **PostgreSQL transactions + outbox/inbox:** accepted instead of distributed transactions. Commit state and an event together; acknowledge only after processing. At-least-once delivery is expected. Event ID/content checks and domain uniqueness prevent repeated effects. Local DB accounts are shared development credentials; distinct database roles are not configured.
2. **RabbitMQ:** durable queues, publisher confirmations, consumer acknowledgements, bounded prefetch, retry queues and dead letters are sufficient for the implemented workflows. It is not used as an immutable event-history store. Admission messages have validated v1 envelopes; job protocols are older unversioned contracts, documented separately.
3. **MinIO:** S3-compatible local storage keeps PDF/image bytes outside SQL. Deterministic card bytes/object identities and conditional creation allow a crashed upload to be safely recovered. Retain metadata/hash lineage; do not overwrite a published artefact casually.
4. **Deterministic allocation:** serialize allocation/admission per exam; stable ordering, input/output hashes and uniqueness constraints protect repeatability. Allocation still runs synchronously through HTTP, not a separate bulk worker.
5. **Resumable ingestion:** batch identity and item index survive hub changes; chunk hashes and final size/checksum protect assembly; exact repeats do not create a second accepted sheet. Ingestion finalisation is synchronous, not a bulk queue.
6. **Immutable scoring revisions:** keys, run manifests, score rows and normalisation snapshots preserve lineage. Revised scoring creates a new run and explanations. Candidate result corrections create a new numbered publication; old history remains accessible through the ownership-checked history API.
7. **Publication boundary:** scheduling is immutable per scoring run. Validation blocks stale/provisional keys, missing/invalid scores and unresolved scans. A failed scheduled release requires a corrected/new run; it is not automatically rescheduled. Source release and outbox commit together; target activation is atomic after complete projection.
8. **Local scope:** the full application stack runs in Docker Compose with migrations and demo seeding. Production secrets, per-role authorisation and public hosting remain outside the local demo scope.

## Scenario status

“Verified” means the stated fixture passed, not the whole real-world scale in the brief. Evidence: [mandatory runs](verification/mandatory-latest.json), [Step 9](verification/step9-latest.json), [load/actions](verification/actions-and-load-latest.json), and [earlier scale evidence](mandatory-scenarios.md).

| # | Status and limit |
| --- | --- |
| 1 | Verified: timeout after charge, duplicate and delayed callbacks, reconciliation; simulated gateway only |
| 2 | Verified: deterministic/capacity/accessibility tests, default 2,000 persisted applicants; prior explicit 900,000 persisted allocation evidence recorded separately |
| 3 | Missing: targeted centre cancellation, limited reallocation, card invalidation/notifications |
| 4 | Verified recovery: actual worker process killed; 104 PDFs across batches recover without gaps/duplicates. 900,000-PDF throughput untested |
| 5 | Partial photo upload/versioning; targeted priority card regeneration not implemented |
| 6 | Status/download endpoints exist; concurrent release/download stress untested |
| 7 | Verified: interrupted HTTP body, resumable chunks, cross-hub duplicate batch handling |
| 8 | Review queue/decisions and publication blocking exist; 3,000-sheet review throughput untested |
| 9 | Missing: paid objections and exactly-once refund saga; waiver eligibility approval also incomplete |
| 10 | Verified: three answers revised, one dropped, shift-specific re-score/normalisation/explanations |
| 11 | Leases/checkpoints exist; crash recovery at 300,000 re-scored sheets unverified |
| 12 | Partial: independent candidate result store, no early/partial exposure, local lookup test. Exact-minute/20-lakh peak not established |
| 13 | Partial: retry, simulator dedupe and DLQ. 100/s limit, silent-drop detection, fallback/900,000 delivery target missing |
| 14 | Partial: numbered revisions, reasons/history, stale-event protection and simulator deliveries; department-specific selection impact/signatures/day-long outage unverified |
| 15 | Missing: attendance reconciliation and absent-sheet gating |
| 16 | Checksum conflicts and review/DLQ mechanisms exist; full corrupt-image decoding and operator alert scenario unverified |
| 17 | v1 admission schema validation exists; rolling mixed-version compatibility missing |
| 18 | Source score history retained; full destructive merit-list rebuild/replay scenario unverified |

## Verification and performance

`npm run test:step9` passed all groups on 6 December 2026. Ten seeds produced 800 real projection actions, checking visibility, ownership, counts, duplicate deliveries, revision ordering and history after each step. Allocation also has 32 seeded randomized input layouts; that is distinct from randomized allocation action sequences.

The small result test used 200 synthetic candidates, 100 warmup requests and 1,000 requests at each concurrency 1/10/25. It measured 288.59/473.25/488.43 requests/sec with zero errors; p95 5.67/30.28/62.24 ms. Throughput flattened between 10 and 25 while latency grew. Client and service share a process on a Windows i5-1335U laptop; PostgreSQL runs locally. No gateway/WAN/browser traffic is included.

## Known limitations and risks

- Application Dockerfiles, migrations and worker scaling are implemented. Container startup was verified on the local Docker environment; a separate clean-volume and clean-machine run remains to be repeated on the reviewer host.
- Demo staff accounts receive signed JWT sessions with server-enforced role checks. Legacy shared-key access remains as a compatibility path for worker/integration routes and is disabled for UI staff operations. Payment, vendor and department integrations are simulators. Department endpoints are not cryptographically signed.
- Public QR verification depends on the exam service; card status/QR models are not independent rebuildable projections. Targeted revocation/reissue is incomplete.
- Result copying starts after the scheduled time. Releasing can therefore be late. Time is the system clock, not a fully injectable platform clock.
- The old implementation overwrote result rows; migrations cannot reconstruct history already lost before revision support.
- No complete selection/post-allotment model, immutable whole-system replay log, automated backups, production monitoring or capacity proof is supplied.
- Admission has correlation IDs; end-to-end tracing for every HTTP request/job is incomplete. Worker recovery behaviour is documented per transport, not a uniform orchestration saga.
- The implementation was developed before Git commits existed. Submission commits record genuine snapshots now; no fabricated incremental history is supplied.

## AI assistance and review

AI assisted repository inspection, implementation, tests, documentation and local command execution. The checks used to evaluate output include compilation/type checking, live isolated HTTP/database/broker/object-store scenarios, real worker process termination, deliberately interrupted uploads, seeded state-model assertions and measured authenticated lookup traffic. Test outputs and scope limitations are retained. AI output is not treated as proof by itself; the author must understand and be able to change the submitted code during review.
