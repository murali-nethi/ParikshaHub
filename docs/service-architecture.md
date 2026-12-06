# Working service and event architecture — Step 3

Implemented and verified locally on 2026-12-06. This step covers the paid-application admission flow; it does not mark all assessment scenarios complete.

## Responsibilities and ownership

| Service | Port | Owned database | Responsibility |
| --- | --- | --- | --- |
| Candidate | 4101 | `parikshahub` | Identity, applications, payment ledger/callbacks, application/payment outbox; existing candidate result projections and delivery jobs remain here. |
| Eligibility | 4103 | `parikshahub_eligibility` | Join application and payment facts, retain incomplete admission state, apply the `paid-fee-v1` policy, record a single eligibility decision and emit it transactionally. |
| Exam | 4102 | `parikshahub_exam` | Consume eligible applicants, own allocation, card jobs, ingestion, answer keys and scoring/publication records. |

The gateway on 4000 remains a health scaffold and is **not counted** as a domain service. Documents, scoring and notifications remain separate worker packages. The shared `packages/events` library supplies transport/transaction mechanics, not shared domain storage.

Each runtime receives only its service's database connection. Eligibility never queries candidate tables, and exam never queries eligibility or candidate tables. Local development still uses a common PostgreSQL account across distinct databases; database-role isolation is not claimed.

```mermaid
flowchart LR
  Candidate[Candidate service] --> CDB[(Candidate DB and outbox)]
  CDB -->|ApplicationSubmitted / PaymentConfirmed| Broker[RabbitMQ]
  Broker --> Eligibility[Eligibility service]
  Eligibility --> EDB[(Eligibility DB, inbox and outbox)]
  EDB -->|ApplicantEligible| Broker
  Broker --> Exam[Exam service]
  Exam --> XDB[(Exam DB, inbox and applicants)]
```

## Admission rules

Application submission writes the application, fee intent and complete submission snapshot in one transaction. Successful payment handling updates payment/application state and records `PaymentConfirmed` in that same transaction. A timeout or pending payment cannot admit a candidate.

Eligibility persists either fact first and waits for the other. Only a valid three-preference application plus a confirmed 50,000-paise payment satisfies `paid-fee-v1`. One decision produces one `ApplicantEligible` outbox row. Conflicting immutable submission snapshots or payment identities are rejected. Exam saves the applicant and all three preferences together with its inbox receipt. Admission takes the same exam lock used by allocation so the allocation input cannot change mid-run.

`POST /internal/applicants/batch` is disabled by default. Existing fixture tests explicitly set `ALLOW_MANUAL_APPLICANT_IMPORT=true`; this is not the normal application path.

## Event delivery guarantees

- Durable direct exchange `parikshahub.domain.v1.events`; routing keys match event names.
- Durable queues `.eligibility` and `.exam`, each with `.retry` and `.dead` queues. All are beneath the `parikshahub.domain.v1` prefix.
- Persistent messages and publisher confirmations. Outbox rows are marked published only after confirmation. Publishers claim batches with `FOR UPDATE SKIP LOCKED`; multiple instances can run without double-claiming a row.
- Delivery is **at least once**. A crash after broker confirmation but before database commit can replay the message. A crash after consumer commit but before ACK can also replay it. The transactional inbox makes repeated effects idempotent.
- Inbox, domain changes and any derived outbox entry commit together. Event IDs and payload hashes detect conflicting reuse; per-application locks serialize concurrent application/payment deliveries.
- Transient consumer failures wait one second before retry, with eight total attempts. Invalid/unsupported contracts go directly to dead letter. Replacement messages are confirmed before ACKing the original, and retain the original body.
- The polling runtime reconnects after broker connection loss/startup failure. Pending outbox rows remain in PostgreSQL while disconnected. Consumer prefetch is 10 and publisher batches are limited to 50.
- `EVENT_TRACE=true` writes event ID, correlation ID, type and processing outcome without names, contact details or event payloads. Correlation ID is the application UUID across the entire admission chain.

Dead letters require inspection, correction of the dependency or producer, and operator-controlled replay of the original envelope to its routing key. There is no automatic dead-letter purge or replay endpoint in this step. A corrected event body needs a new event ID; never change an already processed event's content under its old ID.

## Local setup and operation

With the existing candidate/exam `.env` files configured and PostgreSQL/RabbitMQ running:

```powershell
npm install
npm run setup:events
```

Setup builds the shared event library, creates the eligibility database if missing, and applies additive Prisma migrations. It creates `services/eligibility-service/.env` only if absent and preserves all existing environment files and data. The candidate migration enriches only unsent legacy application events from the current stored application/profile. It cannot reconstruct historical photo snapshots; already-published events are untouched. Fresh infrastructure initialization also creates the eligibility database.

Start these in separate terminals:

```powershell
npm run dev:candidate
npm run dev:eligibility
npm run dev:exam
```

All three expose `/health` and `/ready`; readiness checks database access and broker connection. Eligibility provides an operator-authenticated `GET /internal/eligibility/:applicationId` for received-fact and decision status, without returning the candidate snapshot. Restart services after changing environment settings. The existing UI still uses candidate port 4101 and exam port 4102.

## Verification

Run `npm run test:architecture`. The runner creates three uniquely named disposable databases, applies migrations, uses isolated RabbitMQ queues, runs the tests and removes only its own test resources. It uses the local candidate database connection for database creation, or `ARCH_TEST_ADMIN_URL` when provided. It never resets the development databases.

On 2026-12-06 the eight architecture cases and existing Scenario 1 regression passed:

1. Payment before application, eight concurrent duplicate deliveries and exactly one eligibility decision; conflicting IDs and unsupported versions rejected.
2. Injected failure before commit rolls back receipt, decision and outbox; replay succeeds.
3. Missing district rolls back the exam applicant/preferences/receipt together; dependency repair allows replay.
4. Registration/application/payment through HTTP reaches exam via RabbitMQ, including eligibility runtime stop/restart, duplicate callback and publisher replay; unpaid applications remain ineligible and manual import is blocked.
5. Invalid event goes to dead letter while valid work continues.
6. Transient failure retries successfully after its dependency appears.
7. Unavailable broker endpoint leaves outbox pending; correcting the endpoint allows reconnect and publication.
8. Exhausted retries preserve the original event in dead letter without a partial applicant or inbox receipt.

These are small integration fixtures with runtime stop/restart and a refused broker endpoint, not OS process-kill, full broker-restart or 900,000-applicant load evidence. Schema version 1 is validated; mixed-version compatibility (scenario 17) remains pending.

Additional checks on the same date: `npm run build` and `npm run typecheck` passed across all workspaces. The two existing Scenario 2 regression tests passed (small database/API fixture plus separate in-memory 900,000-applicant benchmark). After local setup, `/ready` returned HTTP 200 on ports 4101, 4102 and 4103, and the candidate admission outbox had no unpublished rows. This is a point-in-time readiness check, not a throughput guarantee.

## Remaining scope

Fee-waiver approval, refund/objection sagas, photo-change propagation, independent card/QR projections, system-wide event version compatibility, and bulk allocation/ingestion worker queues remain separate work. Existing result-notification transport is unchanged and still needs the assessment's publication/delivery improvements. Step 3 does not provide full-stack Docker packaging or cloud deployment; deployment remains excluded.
