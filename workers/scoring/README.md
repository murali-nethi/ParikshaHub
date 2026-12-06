# Scoring worker

The scoring worker consumes durable run messages from RabbitMQ and processes each run in 400-sheet PostgreSQL transactions. It stores per-question score changes, the prior result, and a cursor with each committed batch so a restarted worker can resume. An expired lease can be reclaimed. Finalization computes population statistics for each shift and the whole exam, applies the documented normalization formula, ranks candidates by normalized marks, fewer wrong answers, earlier date of birth, then application ID, and saves an explanation for each score.

Run the infrastructure and exam API, then start the worker in another VS Code terminal:

```powershell
npm run dev:exam
npm run dev:scoring
```

The operator API is documented in the project README. Create a draft key at `POST /internal/answer-keys`, publish it at `POST /internal/answer-keys/:keyId/publish`, then start a run at `POST /internal/scoring/runs`. Check progress at `GET /internal/scoring/runs/:runId`, the merit list at `GET /internal/scoring/runs/:runId/merit-list`, and a candidate's mark-change explanation at `GET /internal/scoring/results/:applicationId?examCode=...`.

RabbitMQ retry and dead-letter queues are durable. Each run is claimed with a renewable database lease; duplicate delivery is safe because results are unique by run and application and batch cursor changes commit atomically with result inserts.
