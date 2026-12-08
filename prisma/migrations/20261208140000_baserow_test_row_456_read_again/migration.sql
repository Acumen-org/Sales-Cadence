-- Owner, 8 Dec 2026 ("merge it and clean"): read again, row 456 of the production Baserow meetings
-- table (2847) became a meeting with an internal meeting's recording made the day before, which the
-- recording check let through by a day. That meeting was deleted in Cadence; with the check now
-- strict, the row is read once more and held with a ticket. Only while it is still settled with its
-- meeting gone; on any other database there is no such row and nothing changes.
UPDATE "BaserowMeetingRow"
SET "status" = 'WAITING', "meetingId" = NULL, "reason" = NULL, "problem" = false, "notifiedAt" = NULL, "ticketId" = NULL,
    "firstSeenAt" = CURRENT_TIMESTAMP, "lastCheckedAt" = CURRENT_TIMESTAMP
WHERE "tableId" = 2847 AND "rowId" = 456 AND "status" IN ('IMPORTED', 'DUPLICATE') AND "meetingId" IS NULL;
