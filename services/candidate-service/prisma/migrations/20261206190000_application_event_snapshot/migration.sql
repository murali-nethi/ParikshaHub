-- Upgrade only unsent legacy events. Already-published history stays immutable.
UPDATE "OutboxEvent" AS o SET payload = jsonb_build_object(
  'applicationId', a.id, 'candidateId', c.id, 'examId', a."examId",
  'fullName', c.name, 'dateOfBirth', to_char(c."dateOfBirth", 'YYYY-MM-DD'),
  'submittedAt', to_char(a."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'districtPreferences', (SELECT jsonb_agg(p."districtId" ORDER BY p.rank) FROM "ApplicationPreference" p WHERE p."applicationId" = a.id),
  'needsGroundFloor', a."needsGroundFloor", 'needsScribe', a."needsScribe",
  'photoObjectKey', c."photoObjectKey", 'photoVersion', c."photoVersion"
)
FROM "Application" a JOIN "Candidate" c ON c.id = a."candidateId"
WHERE o."aggregateId" = a.id::text AND o."eventType" = 'ApplicationSubmitted'
  AND o."publishedAt" IS NULL AND NOT (o.payload ? 'districtPreferences');
