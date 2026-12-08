-- Owner, 8 Dec 2026 ("merge it and clean"): rows 455 and 456 of the production Baserow meetings table
-- (2847) were the owner's test: the post-meeting form filled in the day before the meeting, with an
-- internal meeting's recording. Row 455 became a meeting (deleted in Cadence the same day) and 456 was
-- linked to it. Both are read again from the start, so the real post-meeting forms of those 9 December
-- meetings come in; until then the new checks hold them, each with a ticket. Only while they are still
-- settled with their meeting gone; on any other database there are no such rows and nothing changes.
UPDATE "BaserowMeetingRow"
SET "status" = 'WAITING', "meetingId" = NULL, "reason" = NULL, "problem" = false, "notifiedAt" = NULL,
    "firstSeenAt" = CURRENT_TIMESTAMP, "lastCheckedAt" = CURRENT_TIMESTAMP
WHERE "tableId" = 2847 AND "rowId" IN (455, 456) AND "status" IN ('IMPORTED', 'DUPLICATE') AND "meetingId" IS NULL;
