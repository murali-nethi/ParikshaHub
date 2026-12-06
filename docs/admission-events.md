# Admission events — version 1

This contract covers Step 3 only; the full assessment-wide event catalogue remains pending.

Every envelope has `eventId` (UUID), `schemaVersion: 1`, `source`, `eventType`, `occurredAt` (UTC ISO timestamp), `correlationId` (application UUID), and `payload`. Outbox creation time supplies `occurredAt`; event identity/time stay stable across publication retries. Consumers validate the source/type pairing and reject unsupported schema versions.

| Event / routing key | Producer | Consumer | Payload |
| --- | --- | --- | --- |
| `ApplicationSubmitted` | candidate-service | eligibility-service | applicationId, candidateId, examId, fullName, dateOfBirth (date or null), submittedAt, three distinct districtPreferences, needsGroundFloor, needsScribe, photoObjectKey (string or null), photoVersion |
| `PaymentConfirmed` | candidate-service | eligibility-service | applicationId, paymentId, amountPaise (50000) |
| `ApplicantEligible` | eligibility-service | exam-service | ApplicationSubmitted snapshot plus paymentId and policyVersion (`paid-fee-v1`) |

No ordering between application and payment delivery is assumed. A duplicate event ID with the same validated content is acknowledged without applying effects again. Reusing an ID with different content is a contract violation. The eligibility decision is immutable under this contract; corrections/withdrawals require a future explicitly versioned domain transition, not an overwrite of these events.

Payloads intentionally omit passwords, password hashes, email and phone. Application facts include candidate identity and accessibility information needed for allocation/cards; restrict broker/database access accordingly. Current local credentials are shared development credentials, not per-service authorization.

See [service architecture](service-architecture.md) for queue names, retries, dead letters, setup and evidence. The executable schemas live in `packages/events/src/index.ts`.
