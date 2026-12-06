# Operations

## Running system and scope

Deployment is excluded. The full local platform runs in Docker Compose: PostgreSQL 16, Redis 7, RabbitMQ 3 management, a locally built MinIO image, React, the three domain APIs and all three worker packages. No public deployment, managed backup, production TLS or external vendor service is supplied. Redis is not on the current request path.

Follow [README](../README.md) for startup and accounts. Fresh container startup is `docker compose up --build --wait`; migrations and demo seed data run in the one-shot init service first. A host-Node fallback may use `npm run setup:local` followed by `npm run dev:local`.

Use `docker compose ps` and `docker compose logs --tail 100`. Check `/health` and `/ready` on ports 4101, 4102, 4103; readiness returns 503 for unavailable dependencies. Readiness is a point-in-time check, not an end-to-end guarantee. The UI is on 5173; the optional gateway is not required.

## Repeatable checks and simulators

- `npm run test:step9`: mandatory live scenarios, publication/notification regression, random actions and lookup load.
- `npm run test:architecture`: three-service event path, rollback, reordering, retries and dead letters.
- `npm run test:mandatory -- --scenario=4`: actual document-worker process kill/recovery, 104 PDFs.
- `npm run test:mandatory -- --scenario=2 --applicants=900000`: explicit full persisted allocation; requires appreciable database disk/memory and time.
- `npm run test:verification`: ten seeds/800 actions and 3,000 authenticated lookup measurements; `VERIFY_SEED` selects a replay starting seed.

Tests use generated database/queue/bucket namespaces, and clean their own resources. An abrupt termination can leave test resources; inspect the recorded namespace before any cleanup. Never drop/reset development databases to repair a failing test. Reports are in `docs/verification`.

Payment simulator: checkout with `timeout: true`, then callback with a stable `providerEventId` and `delaySeconds: 3600`; resend it. Status-query accepts PENDING/FAILED/PAID. These inject simulated provider observations; no money leaves the machine.

Scanning CLI (paths contain synthetic data):

```powershell
npm run simulate:scan -- HUB-01 BATCH-DEMO 1 1 SCAN-DEMO '<qr-token-or-verification-url>' .\sheet.pdf .\answers.json
```

The sidecar is an array of 150 options/nulls. Create/use stable batch identity; rerun with matching index/content after interruption. The test runner generates its fixtures and deliberately truncates the HTTP upload. SMS, WhatsApp and department simulators persist receipts; the x-simulator-failure header injects a failed request. They do not implement a real vendor's silent drops, receipt delays or 100/s throttle.

## Scale and back-pressure

Run a second `npm run dev:documents`, `dev:scoring` or `dev:notifications` in another terminal to add an instance. Each gets a distinct worker ID. Do not launch a second whole local app group on occupied API ports. Use individual worker terminals when deliberately stopping/killing a component. Database leases/checkpoints and RabbitMQ unacknowledged delivery support recovery; finite retry/dead-letter handling bounds poison work.

Default worker prefetch is small (normally 1); admission prefetch is 10. Queue depth absorbs temporary outages but does not create capacity. PostgreSQL connection limits, disk and object storage must be considered before increasing worker count. Allocation and scan finalisation still execute in HTTP transactions; they cannot currently be scaled as independent queued worker types. Restart workers after broker connection failure if the process exits; admission runtime has its own reconnect loop, but uniform reconnection is not claimed for all workers.

| Workload | Requirement arithmetic | Current evidence / implication |
| --- | --- | --- |
| Result lookup | 2,000,000 / 3,600 = about 556 requests/sec average | Local maximum measured 488.43 requests/sec at 25 concurrent requests; no proof of the required peak or headroom |
| Notification completion | 900,000 / 1,800 = 500 deliveries/sec | One 100/s SMS vendor needs at least 9,000 seconds (150 minutes), excluding retries; the 30-minute requirement needs other channels/capacity or a policy change |
| Silent SMS drops | 2% of 900,000 = 18,000 | No receipt-based fallback implementation; current simulator dedupe does not establish human delivery |
| Admit card downloads | 900,000 / 48 hours = about 5.21/sec average | Bursts dominate; current API issues object-store downloads, but load/peak distribution is unmeasured |
| Admit card generation | 900,000 PDFs | Verified crash recovery uses 104 PDFs, about 41 seconds inside the latest fault test; includes kill/wait overhead and is not a steady-state generation benchmark |
| Scans | 200,000/night | Chunked resumable protocol verified on small fixtures; nightly volume throughput unmeasured |

## Measured result lookup test

6 December 2026, Node 22.13.1, Windows, Intel i5-1335U (12 logical CPUs), local PostgreSQL; client and service share a process. Fixture: 200 synthetic candidates, 100 warmups, 1,000 measured requests per level, alternating `/results/me` and owned application lookup. All responses are checked for owner, marks and active revision. The source scoring API is not needed by these read endpoints.

| Concurrent requests | Requests/sec | p50 ms | p95 ms | p99 ms | Errors |
| --- | --- | --- | --- | --- | --- |
| 1 | 288.59 | 3.00 | 5.67 | 7.66 | 0/1000 |
| 10 | 473.25 | 19.52 | 30.28 | 38.11 | 0/1000 |
| 25 | 488.43 | 50.58 | 62.24 | 67.16 | 0/1000 |

Throughput barely improves from 10 to 25 while p95 doubles: this is the first observed diminishing-return region, not a measured hard failure threshold. Shared client/server CPU, DB queries and connection contention may contribute; no profiling isolates the bottleneck. Measure a separate-process load generator, larger retained history, network latency and more concurrency before setting a production capacity target. Current lookups read active release IDs from PostgreSQL; Redis caching is not implemented.

## Recovery runbook

| Symptom | Inspect | Recovery / correctness boundary |
| --- | --- | --- |
| Payment timeout | Payment, GatewayCharge, callback identity and admission outbox | Query provider simulator; replay same callback identity. Never create another charge to resolve uncertainty; PAID cannot regress on a stale negative observation |
| Eligible applicant missing | Candidate outbox, eligibility fact state, inbox/DLQ, exam readiness | Repair dependency/reference data and replay original envelope. No manual batch import in normal operation |
| Card stuck PROCESSING | Job/card lease, owner, lastError, queue unacked count, object key/hash | Restart a document worker; allow lease expiry. Existing committed cards remain unchanged. Do not delete PDF objects or mark READY manually |
| Upload interrupted | Batch manifest, item index, missing chunk numbers/checksums | Resume the same identity with the same bytes; conflicting scan enters review. Do not invent a new candidate sheet to bypass a checksum failure |
| Scoring stops | Run status, lease, cursor, processed/total counts, pinned key manifest | Restart worker after dependencies recover. Inspect FAILED/DLQ before creating a corrected run; do not overwrite old score history |
| Scheduled publication FAILED | failureReason, final-key state, score counts, pending scans/reviews | Resolve the cause and create a corrected/new scoring run and publication. Scheduling metadata is immutable per run |
| Partial projection | Candidate ResultProjection cursor/count vs total, worker logs | Retry the same event/pages. Old complete revision remains visible until the new revision is fully activated |
| Delivery pending/DEAD | Delivery attempts, nextAttemptAt, lastError and simulator receipt/dedupe key | Repair endpoint; inspect original job and replay under the same dedupe key. No automatic universal DEAD reset endpoint exists |
| Broker unavailable | Readiness, queue connections, unpublished outbox | Restore broker and restart workers if needed. Outbox records remain durable; never purge queues as a recovery shortcut |

The database and object store form one logical record of an exam; backups must retain both. A lost broker can lose queued commands because the current Compose RabbitMQ service has no explicit named data volume; database dispatchers retain unfinished work, but disaster recovery after broker container recreation is not verified. Do not claim queue durability across deletion of its container.

## Monitoring and alerts

Implemented observations: service readiness, persisted run counters/leases/errors, RabbitMQ management counts, simulator receipts and test reports. `EVENT_TRACE=true` adds admission correlation IDs without full personal payloads. There is no Prometheus/Grafana/central alert integration.

Proposed operational alarms (not installed): oldest unpublished outbox age above 60 seconds; growing retry/DLQ count; lease age exceeding its timeout; no processed-count progress for two minutes; pending scans/reviews near release; publication status/count mismatch; lookup error rate above 1% or p95 above an agreed SLO; DB disk/connection pressure; MinIO errors. Alerts must identify exam/run/event IDs without logging passwords, tokens, phone numbers or full sheet content.

## Data protection, backup and restore

`.env`, generated clients, build output, dependency folders, logs and local artefacts are excluded from Git. Example infrastructure credentials are public demo defaults, not production secrets. Candidate bearer authentication enforces ownership for private lookups/downloads. Staff routes share a local operator key; fine-grained RBAC, per-department signatures and production key rotation are absent.

Before upgrades, stop writes/workers, retain PostgreSQL dumps for all three databases and copy MinIO objects with their version/hash metadata. Example candidate dump, avoiding binary redirection through PowerShell:

```powershell
docker compose exec -T postgres pg_dump -U pariksha -d parikshahub -Fc -f /tmp/candidate.dump
docker compose cp postgres:/tmp/candidate.dump ./candidate.dump
```

Repeat for `parikshahub_exam` and `parikshahub_eligibility` with distinct filenames. Keep dumps outside Git and protect access. Restore into separate test databases/object storage first, then verify counts, object hashes, pinned keys and published revisions before changing live connection settings. Automated/scheduled backup and a timed full-restore drill have not been implemented. Avoid `docker compose down -v`: it deletes persistent database/object volumes.

## Cost model

No cloud infrastructure is deployed, so there is no quoted hosting bill. For local use, incremental spend is electricity, storage and existing hardware. A **hypothetical planning allowance**, not vendor pricing: application/worker compute $40/month + database $40 + broker $20 + storage/backups $20 + network/contingency $30 = $150/month before tax, SMS/WhatsApp fees and result-day burst capacity. Actual prices depend on region/vendor/retention/availability and must be obtained before any deployment decision.

Storage can dominate: assuming a 250 KB card and 1 MB sheet per candidate, 900,000 candidates require about 1.125 TB before replicas, revisions and backups. One complete card download is about 225 GB of egress at that assumed size. Notification cost is `successful sends × channel unit price + retry/receipt charges`; no real per-message rate is assumed. The illustrative $150 allowance is not a costed production design for this volume.
