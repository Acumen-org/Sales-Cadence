-- 9 December 2026, second step. The rule shipped this morning wanted a transcript's end within 10
-- minutes of the recording file's date; Microsoft dates the file 10 to 45 minutes after the call, so
-- right transcripts were refused too. A transcript now has to match the video's length instead.
--
-- One more wrong transcript, fetched before this morning's fix, is cleared (only if Cadence fetched it):
UPDATE "Meeting" m
SET "transcript" = NULL, "transcriptFormat" = NULL, "transcriptTriedAt" = NULL, "transcriptRefusedAt" = NULL
WHERE m."id" = '0d89d060-34b7-4c16-b282-5b0720d8ebd8' -- 16 Nov: 65:00 video, 46:12 transcript
  AND EXISTS (
    SELECT 1 FROM "AuditLog" a
    WHERE a."entityType" = 'meeting' AND a."entityId" = m."id" AND a."action" = 'teams_transcript_fetch'
      AND a."details"->>'outcome' = 'given'
  );

-- Every recording asked under this morning's rule without a timed transcript is asked again once,
-- whatever its age (a meeting over 30 days old is otherwise never asked again).
UPDATE "Meeting"
SET "transcriptTriedAt" = NULL
WHERE "transcriptTriedAt" >= TIMESTAMP '2026-12-09 12:00:00'
  AND ("transcript" IS NULL OR "transcriptFormat" = 'text');
