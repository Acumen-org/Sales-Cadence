-- 9 December 2026: until today a Teams transcript was matched to a recording within a 90-minute sum
-- of its start and end offsets, so four recordings with no transcript of their own were given a
-- neighbouring call's (checked on production against each video's length and words). Those four are
-- cleared and asked again under the stricter rule; so is one that was right (1 Dec 2026), to show the
-- stricter rule still finds a recording's own. Only a transcript Cadence itself fetched is touched.
UPDATE "Meeting" m
SET "transcript" = NULL, "transcriptFormat" = NULL, "transcriptTriedAt" = NULL, "transcriptRefusedAt" = NULL
WHERE m."id" IN (
    '2304be09-efe8-4a8f-b4c1-1201d01ff82f', -- 9 Nov: had another call of the same day (30:28 video, 32:23 transcript)
    'bc7b138d-a4d2-4b79-b07f-a5eea8b17d92', -- 16 Nov: 53:58 video, 1:04:54 transcript
    'a3102f71-f684-4cc4-85e2-ad4ba3a47c16', -- 23 Oct: 41:10 video, 14:52 transcript
    '6f193d9a-be7b-4d18-a982-51e0e2fa92ed', -- 22 Oct: 58:59 video, 30:08 transcript
    '6ad758d3-f953-4b07-ba5e-a52e1dcf7b1d'  -- 1 Dec, right (23:41 video, 23:38 transcript): asked again as a check
  )
  AND EXISTS (
    SELECT 1 FROM "AuditLog" a
    WHERE a."entityType" = 'meeting' AND a."entityId" = m."id" AND a."action" = 'teams_transcript_fetch'
      AND a."details"->>'outcome' = 'given'
  );
