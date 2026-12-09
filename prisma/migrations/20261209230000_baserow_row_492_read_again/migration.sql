-- Owner, 9 Dec 2026: "If there is extra info, then merge." Row 492 of the production Baserow meetings
-- table (2847) resent a meeting Cadence had (row 491, Jeff Story, 9 Dec, no recording) with its
-- recording, and was settled as a plain duplicate, so the recording was dropped. It is read again,
-- and the recording is added to that meeting, or the row is held with a ticket saying why not. Only
-- while it is still settled that way; on any other database there is no such row and nothing changes.
UPDATE "BaserowMeetingRow"
SET "status" = 'WAITING', "meetingId" = NULL, "reason" = NULL, "problem" = false, "notifiedAt" = NULL,
    "firstSeenAt" = CURRENT_TIMESTAMP, "lastCheckedAt" = CURRENT_TIMESTAMP
WHERE "tableId" = 2847 AND "rowId" = 492 AND "status" = 'DUPLICATE'
  AND "reason" = 'Cadence already has a meeting with these prospects on this day';
