-- Owner, 23 Dec 2026: anyone with Cadence gets a call's transcript, whoever the meeting names.
-- Meetings whose transcript was held back under the old rule (nobody named was on the call)
-- are asked once more by the hourly pass, whatever their age.
UPDATE "Meeting" m SET "transcriptTriedAt" = NULL
WHERE (m."transcript" IS NULL OR m."transcriptFormat" = 'text')
  AND EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."entityType" = 'meeting' AND a."entityId" = m."id" AND a."action" = 'teams_transcript_fetch' AND a."details"->>'outcome' = 'denied');
