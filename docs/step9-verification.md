# Step 9 verification

Run from the project root in PowerShell. No deployment is required.

## Prerequisites

Install dependencies (`npm ci`) and generate Prisma clients (`npm run db:generate --workspaces --if-present`) when preparing a fresh checkout. Start the local infrastructure with `docker compose up -d`. Configure the service `.env` files from their examples. PostgreSQL must allow creation of disposable test databases; RabbitMQ and MinIO must be reachable using the configured local credentials. Tests start their own HTTP servers and workers; normal development app processes are not required.

## Repeat the checks

```powershell
npm run test:step9
```

This stops at the first failing group and writes `docs/verification/step9-latest.json`, including group status and elapsed time. It runs:

1. Mandatory scenarios 1, 2, 4, 7 and 10 using real HTTP, PostgreSQL, RabbitMQ and MinIO where applicable. Scenario 4 kills a worker process and checks recovery. Scenario 7 interrupts an HTTP upload. Default allocation verification persists 2,000 applicants and separately benchmarks 900,000 applicants in memory. The PDF recovery fixture contains 104 cards.
2. Publication guards, atomic result activation, revision ordering, notification retry/deduplication and revised-key scoring regressions.
3. Seeded randomized action sequences and authenticated result-lookup load measurements.

Databases, broker names and object buckets use generated test namespaces. Runners remove their own disposable resources after execution, preserving development data. A forced process termination may leave test resources behind; do not delete development databases or queues to clean them up.

For the focused action/load checks:

```powershell
npm run test:verification
```

For a specific live scenario, for example worker recovery:

```powershell
npm run test:mandatory -- --scenario=4
```

## Random action sequences

Ten seeds each generate 80 actions across three revisions: repeat projection start, append a page, attempt completion, send conflicting metadata, replay a prior page, and submit duplicate pages concurrently. After every action the test compares the live database and authenticated HTTP results with an independent state model. It checks complete-only visibility, monotonic active revisions, exact row and delivery counts, candidate ownership, and immutable revision history. Final reverse-order completion also checks eventual visibility without regression.

On failure, the JSON report records the seed and action trace. Replay that seed as the beginning of a ten-seed batch:

```powershell
$env:VERIFY_SEED = "7"
npm run test:verification
Remove-Item Env:VERIFY_SEED
```

The existing allocation property test additionally checks deterministic capacity/accessibility invariants over 32 randomized input layouts. The new stateful action suite specifically covers result projection and publication ordering; it does not claim randomized coverage of every domain operation.

## Result lookup load

The test creates 200 synthetic candidates and publishes their result read model through real projection HTTP endpoints. It warms up with 100 requests, then measures 1,000 requests at each concurrency level: 1, 10 and 25. Requests alternate between authenticated `GET /results/me` and `GET /results/:applicationId`, rotating all 200 owners. Every response must contain the expected owner, revision and marks. Missing authentication is also checked separately.

`docs/verification/actions-and-load-latest.json` records environment, fixture size, request count, errors, throughput, p50/p95/p99 and maximum latency. Latency includes reading/parsing the response and checking its contents. Requests have a 10-second timeout; HTTP errors, timeouts and incorrect contents count as failures. The test requires zero errors; latency is measured rather than compared with an invented assessment SLA.

This is a local closed-loop test against the candidate service and PostgreSQL. The client and server share a process and machine; the gateway, browser and external network are excluded. It is evidence for these measured conditions, not proof of production capacity or 900,000 simultaneous result viewers. Source scoring services are not needed for these read-model lookups.
