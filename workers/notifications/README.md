# Results and notifications worker

The worker checks scheduled result publications, turns each due publication into a transactional exam-service outbox event, publishes confirmed events to durable RabbitMQ, and acknowledges the outbox only after broker confirmation. It projects published results page by page through the candidate-service internal API, which persists an independent read model and a cursor in its own database. Replayed events/pages are idempotent.

The same worker dispatches candidate SMS and WhatsApp notifications and department result batches. Provider simulators persist idempotency receipts. Delivery rows have renewable leases, exponential retry times, and a terminal DEAD status; transient delivery rows are republished by the database dispatcher when due. Projection/event failures use a RabbitMQ retry queue, with a durable dead-letter queue after repeated failures.

Start PostgreSQL, RabbitMQ, the exam service, and the candidate service, then run:

```powershell
npm run dev:notifications
```

Schedule a completed scoring run using `POST /internal/results/publications` with `{ "scoringRunId": "<uuid>", "scheduledAt": "<ISO timestamp>", "createdBy": "exam-operator" }`. The candidate service exposes `GET /results/me` and `GET /results/:applicationId` for authenticated candidates. Internal simulator receipts are stored in the candidate database and can be inspected through its Prisma models.

Candidate registration accepts an optional E.164 phone number. Result rows are always projected; SMS and WhatsApp deliveries are created when a phone number is available. The department simulator receives paged result batches so large cohorts do not require one oversized request.

Verify the publication and delivery flow with `npm run test:phase7` from the project root. The test exercises the PostgreSQL and RabbitMQ integration, including duplicate event/provider requests and a provider failure followed by successful retry.

