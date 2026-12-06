# Event and queue catalogue

This is the implemented wire contract. Admission domain events and older worker commands have different envelopes; they are not presented as a uniform, fully versioned protocol. All queue names below are literal defaults. Tests prefix worker names with `WORK_QUEUE_NAMESPACE`; admission tests pass a separate namespace to the shared runtime.

## Admission domain events — schemaVersion 1

Exchange: `parikshahub.domain.v1.events` (durable direct). JSON envelopes:

```json
{
  "eventId": "00000000-0000-4000-8000-000000000001",
  "schemaVersion": 1,
  "source": "candidate-service",
  "eventType": "PaymentConfirmed",
  "occurredAt": "2026-12-06T10:00:00.000Z",
  "correlationId": "00000000-0000-4000-8000-000000000002",
  "payload": {
    "applicationId": "00000000-0000-4000-8000-000000000002",
    "paymentId": "00000000-0000-4000-8000-000000000003",
    "amountPaise": 50000
  }
}
```

`eventId`, `correlationId`, application/candidate/payment identifiers are UUIDs. `occurredAt` is UTC ISO time; retries preserve envelope identity/time. `correlationId` must equal the application ID. Source/type pairs and schemaVersion are validated in `packages/events/src/index.ts`.

| Type / routing key | Producer | Consumer | Payload |
| --- | --- | --- | --- |
| ApplicationSubmitted | candidate-service | eligibility-service | applicationId, candidateId, examId (1–40 chars), fullName (2–120), dateOfBirth (ISO date or null), submittedAt (ISO datetime), districtPreferences (exactly three distinct IDs), needsGroundFloor, needsScribe, photoObjectKey (string or null), photoVersion (nonnegative integer) |
| PaymentConfirmed | candidate-service | eligibility-service | applicationId, paymentId, amountPaise (exactly 50000) |
| ApplicantEligible | eligibility-service | exam-service | ApplicationSubmitted snapshot plus paymentId and policyVersion `paid-fee-v1` |

| Queue | Bindings / behaviour |
| --- | --- |
| parikshahub.domain.v1.eligibility | ApplicationSubmitted, PaymentConfirmed |
| parikshahub.domain.v1.exam | ApplicantEligible |
| Each main queue + `.retry` | 1-second TTL, dead-letters to its main queue through the default exchange |
| Each main queue + `.dead` | Permanent schema/content failures or exhausted retries; operator inspection required |

Durable/persistent delivery with publisher confirms; outbox publication is recorded only after confirmation. Consumer inbox receipt, domain effects and derived outbox commit together. Same ID/content is a no-op; conflicting ID/content is rejected. Application and payment may arrive in either order. Eight total attempts for transient handler failures; permanent unsupported contracts go directly to dead letter. Prefetch 10, outbox batches 50, default dispatch poll 1 second. This is at-least-once transport with idempotent effects, not exactly-once network delivery.

## Document jobs — unversioned v1 implementation

Exam API writes `AdmitCardJob` records transactionally with the run; document workers poll pending jobs through operator HTTP and publish `{ "jobId": "UUID" }`. Main exchange `documents.jobs`, routing key `admit-card`, main queue `documents.admit-cards`. Retry exchange/queue: `documents.retry` / `documents.admit-cards.retry`; dead exchange/queue: `documents.dead` / `documents.admit-cards.dead`.

Job ID identifies durable work, not an individual event. Each batch claims its database lease, and each card has guarded ownership and completion. Duplicate commands cannot commit a second card. A live lease defers a retry without consuming its failure budget. On errors, `x-retry-count` increments; after ten attempts work goes dead. Retry delay defaults to 5 seconds (`DOCUMENTS_RETRY_DELAY_MS`), prefetch defaults to 1. Messages are persistent and confirmed before publication metadata/ACK transitions. Invalid JSON is rejected; do not assume every malformed payload is preserved in a DLQ.

MinIO object identity, deterministic PDF content and conditional upload protect the crash boundary between object creation and DB completion. Messages contain IDs, not PDF bytes.

## Scoring jobs — unversioned v1 implementation

Producer/consumer: exam-domain scoring worker polls pending `ScoringRun` records and publishes `{ "runId": "UUID" }`. Exchange `scoring.jobs`, key `score`, queue `scoring.runs`; retry exchange/queue `scoring.retry` / `scoring.runs.retry`; dead exchange/queue `scoring.dead` / `scoring.runs.dead`.

The run stores immutable key manifest, previous-run identity and normalisation version. DB lease is 60 seconds with 15-second heartbeat; rows and cursor checkpoints commit in batches. Retries resume durable progress. Default retry delay is 5 seconds (`SCORING_RETRY_DELAY_MS`); error retry budget is ten attempts. Exhausted runs become FAILED. Retry count is carried in `x-retry-count`; `x-last-error` is bounded. A live claim is deferred; run/result uniqueness prevents duplicate scoring effects. The job payload has no explicit schema version, and rolling mixed-version compatibility is not implemented.

## ResultPublished — separate result outbox

Exam publication and `ResultEventOutbox` insertion commit together. The notification dispatcher polls this outbox through HTTP, sends a confirmed persistent message, then acknowledges the outbox row:

```json
{
  "kind": "result",
  "eventId": "00000000-0000-4000-8000-000000000001",
  "payload": {
    "publicationId": "00000000-0000-4000-8000-000000000002",
    "examCode": "SRE-2026",
    "scoringRunId": "00000000-0000-4000-8000-000000000003",
    "publishedAt": "2026-12-06T10:00:00.000Z",
    "totalCount": 200,
    "revision": 1,
    "revisionReason": "Initial final results"
  }
}
```

This protocol has no `schemaVersion` field. `eventType: ResultPublished` is persisted in the source outbox, not included as a top-level transport field. The worker reads authoritative revision metadata from the released-publication API. Old payloads without revision fields can therefore still be projected, but this is not general event-version negotiation.

Main exchange `results.events`, key `result.published`, queue `notifications.result-events`. Projection state deduplicates event/publication/revision identity. Pages use an application-ID cursor; cursor checks and immutable per-publication rows make retries safe. Completion checks exact counts and time; the active release pointer moves only forward. Notifications remain gated until activation.

## Notification and department jobs

Dispatcher reads due database delivery records and sends `{ "kind": "sms", "id": "UUID" }`, with kind `sms`, `whatsapp` or `department` (legacy `notification` is also recognised by the worker). Exchange `notifications.deliveries`, key `deliver`, queue `notifications.delivery-jobs`. IDs refer to persisted payloads and delivery leases.

Shared retry exchange/queue: `notifications.retry` / `notifications.retry.wait`. Shared dead exchange/queue: `notifications.dead` / `notifications.dead-letter`. Retry queue expires back to the result-event route; the result consumer dispatches by `kind`. Transport retry delay defaults to 5 seconds; exhausted projection/transport processing is dead-lettered after nine attempts. Poll interval defaults to 2 seconds, prefetch 1, projection page size 400. Vendor failures additionally use the candidate DB's exponential backoff (`NOTIFICATIONS_RETRY_BASE_MS`, default 5 seconds), attempts and DEAD state. A successfully republished command is not proof of successful external delivery.

Dedupe keys: `result:<publicationId>:<applicationId>:sms|whatsapp`; department pages use `department:<publicationId>:<lastApplicationId>`. Simulators store receipts with unique dedupe keys. Replay retains the same key, so a response lost after acceptance does not create another simulator receipt. Candidates without a phone receive no SMS/WhatsApp job.

## Department verification — current limit

`POST /internal/simulators/department/results` receives `{ dedupeKey, examId, payload }`; payload contains publicationId, examId, publishedAt and result rows (applicationId, normalizedMarks, meritRank). Authentication is `x-exam-operator-key`, compared with the configured local shared key. Repeated keys return the prior receipt. The endpoint is a simulator, not a complete department subscriber integration.

**There is no department payload signature, timestamp signature check, per-department secret, post filter or key rotation protocol.** A department can currently authenticate only the shared operator header, not independently verify a signed notification. Signed department notifications in the original brief remain unfinished; do not document an invented HMAC contract. The gateway callback HMAC is a different, implemented interface described in OpenAPI.

## Replay, ordering and privacy

After correcting a dependency, inspect the dead letter and republish the original body to its original main exchange/key. Resetting failed DB workflow state may also be necessary; there is no generic replay endpoint. Do not edit an already-consumed event under the same ID or purge queues to resolve an incident. Record original ID, reason and operator action. Corrections to results use new runs/publication revisions.

Admission events include identity/accessibility snapshots but omit email, phone and password material. Notifications carry recipients in persisted delivery records, not the ID-only broker command. Restrict access to databases, management consoles and object storage. The local shared credentials are demonstration defaults. Admission trace mode logs IDs/type/outcome, not full payloads; universal request/job tracing remains incomplete.
