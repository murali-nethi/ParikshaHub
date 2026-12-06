# ParikshaHub

A recruitment examination platform built with React/Vite, Express/TypeScript, PostgreSQL/Prisma, RabbitMQ and MinIO. Three domain services own separate databases; document, scoring and notification workers process durable jobs. Redis is provided by Compose but is not currently used by the application.

**Deployment is excluded by the revised assignment.** No hosted URL is supplied. Source: [murali-nethi/ParikshaHub](https://github.com/murali-nethi/ParikshaHub). A walkthrough video has not been recorded or linked.

## Start from a fresh clone

### Container-only startup

Only Docker with the Compose plugin is required:

```powershell
docker compose up --build --wait
```

Open http://localhost:5173. This starts migrations and demo seeding, PostgreSQL, Redis, RabbitMQ, MinIO, the three domain services, three workers and the React frontend.

Scale or restart workers independently:

```powershell
docker compose up -d --scale documents=3
docker compose restart scoring
docker compose kill -s SIGTERM documents
docker compose up -d documents
```

Prerequisites: Docker Desktop/Engine with Compose v2. No host Node.js or npm installation is required. Ports 4101–4103, 5173, 5432, 6379, 5672, 15672, 9000 and 9001 must be available.

From the repository root:

```powershell
docker compose up --build --wait
```

The startup service applies migrations, runs setup and seeds demo data before domain services start. Open [http://localhost:5173](http://localhost:5173).

For later starts use `docker compose up --wait`. Use `docker compose stop` to stop the stack and preserve database/object volumes.

## Accounts and local access

No candidate account is pre-created. Use **Create account** with synthetic details, a date of birth and a password of at least 10 characters. Add an international-format phone to exercise notification simulators. Registration returns a bearer token for API use.

Open **Operator workspace** and sign in with one of the demo staff accounts below. Server middleware verifies the staff role before allowing each operation.

| Staff role | Email | Default demo password |
|---|---|---|
| Exam admin | admin@parikshahub.local | Admin@2026 |
| Finance officer | finance@parikshahub.local | Finance@2026 |
| Centre coordinator | centre@parikshahub.local | Centre@2026 |
| Scanning operator | scanning@parikshahub.local | Scanning@2026 |
| Review officer | review@parikshahub.local | Review@2026 |
| Subject expert | subject@parikshahub.local | Subject@2026 |
| Department officer | department@parikshahub.local | Department@2026 |

| Component | Address / command |
| --- | --- |
| Candidate API | http://localhost:4101 |
| Exam API | http://localhost:4102 |
| Eligibility API | http://localhost:4103 |
| RabbitMQ management | http://localhost:15672; demo credentials pariksha / pariksha |
| MinIO console | http://localhost:9001; demo credentials pariksha / pariksha-local-only |
| Document worker | `npm run dev:documents` |
| Scoring worker | `npm run dev:scoring` |
| Notification worker | `npm run dev:notifications` |

The optional gateway on 4000 is a health scaffold; the web application calls candidate/exam directly. To run components separately, use `dev:candidate`, `dev:eligibility`, `dev:exam`, `dev:web` and the worker commands in separate terminals. To scale a worker locally, start its command in another terminal. Each instance has its own identity; database leases protect ownership. There are no Compose application-worker services to scale.

## Candidate-to-result walkthrough

1. Register, optionally upload a photo, and submit three distinct district preferences and accessibility needs. The fee is ₹500.
2. Use simulated checkout. A timeout can occur after a successful charge; repeat the callback or reconcile with a status query. Confirmed payment admits an application through Candidate → Eligibility → Exam events.
3. Run allocation and queue admit cards. The document worker creates PDFs with QR codes in MinIO. Candidate downloads are authenticated; QR verification is public.
4. Use the scanning CLI in [operations](docs/operations.md) with a 150-response OMR sidecar. Interrupted uploads resume with the same batch/index identity; conflicts enter review.
5. Publish a key for each distinct shift, score, revise with reasons and re-score. Mark each current key **final** before scheduling publication.
6. Schedule a completed run. Subsequent result revisions require a reason. The notification worker checks due publications, copies results into the candidate database, activates a complete revision atomically and dispatches simulator deliveries.

Publication fails closed if final keys, scoring, scans or reviews are unresolved. Results never become visible early or partly; copying can delay visibility beyond the announced minute. See [solution](docs/solution.md) for this trade-off.

## Repeat verification

With infrastructure running:

```powershell
npm run build
npm run typecheck
npm run test:architecture
npm run test:step9
```

`test:step9` runs all five mandatory live scenarios, publication/notification regressions, 800 seeded randomized actions and 3,000 authenticated lookups. It creates disposable databases, queues and buckets instead of resetting development data. PostgreSQL credentials must permit temporary database creation.

```powershell
npm run test:mandatory -- --scenario=1,2,4,7,10
npm run test:mandatory -- --scenario=2 --applicants=900000
npm run test:publication
npm run test:verification
```

The focused verification command includes the load test and action sequences. Set `VERIFY_SEED` to reproduce a failing seed batch. Default allocation uses 2,000 persisted applicants plus a separate 900,000-applicant in-memory benchmark; the full persisted option is explicit. Worker-kill recovery uses 104 PDFs, not 900,000 PDFs. Legacy `test:scenarios` and individual workspace tests may use configured databases; prefer the isolated commands above.

Latest complete Step 9 run: all groups passed in about 246 seconds. At 1 / 10 / 25 concurrent requests, result lookups measured 288.59 / 473.25 / 488.43 requests/sec, p95 5.67 / 30.28 / 62.24 ms, with zero errors. These are local measurements, not production capacity claims.

## Submission documents

- [Solution: requirements, decisions, coverage and limitations](docs/solution.md)
- [OpenAPI specification](docs/openapi.yaml)
- [Events and queues](docs/events.md)
- [Operations, recovery, scaling and cost assumptions](docs/operations.md)
- [Verification instructions](docs/step9-verification.md)
- [Combined results](docs/verification/step9-latest.json)
- [Load and action measurements](docs/verification/actions-and-load-latest.json)
- [Mandatory scenario evidence](docs/mandatory-scenarios.md)

Earlier phase notes and CHECKLIST.md are historical working records. The documents above describe the current scope. No deployment, video, full staff RBAC, refund saga or production-throughput claim is implied.
