# Documents worker

The documents worker generates admit cards from durable `AdmitCardBatchJob` rows. It polls for unpublished jobs, publishes persistent RabbitMQ messages, leases a job and individual cards, renders a PDF with the candidate photo and verification QR, and stores it at a stable versioned key in MinIO. PostgreSQL status updates make the process idempotent; expired leases and RabbitMQ redelivery recover work after a worker exits.

Start the local infrastructure, then run the exam and candidate APIs and the worker in separate VS Code terminals:

```powershell
npm run dev:exam
npm run dev:candidate
npm run dev:documents
```

Start a generation run as an exam operator:

```powershell
$headers = @{ 'x-exam-operator-key' = 'parikshahub-local-exam-operator-key' }
Invoke-RestMethod -Method Post -Uri http://localhost:4102/admit-cards/generate -Headers $headers -ContentType 'application/json' -Body '{"examCode":"SRE-2026"}'
```

The response includes a run ID and total card/job counts. The candidate service exposes `GET /admit-cards/me` and `GET /admit-cards/:applicationId`; READY cards include a short-lived signed MinIO download URL. The public QR path validates the card version without returning candidate PII.

Run the crash-recovery integration scenario against the local Docker services:

```powershell
npm --workspace @parikshahub/documents-worker test
```

The test intentionally crashes its first worker after half of a small batch, restarts another worker, and checks that every application has one READY card whose stored PDF matches its SHA-256 checksum.

