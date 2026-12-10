-- 9 December 2026, third step. What the second step recorded in Activity showed that Microsoft dates a
-- Teams recording's file when the recording starts (each right transcript began within seconds of it
-- and ran exactly the video's length), not after it ends, so right transcripts were still refused.
-- Every recording asked today without a timed transcript is asked once more under the corrected rule.
UPDATE "Meeting"
SET "transcriptTriedAt" = NULL
WHERE "transcriptTriedAt" >= TIMESTAMP '2026-12-09 12:00:00'
  AND ("transcript" IS NULL OR "transcriptFormat" = 'text');
