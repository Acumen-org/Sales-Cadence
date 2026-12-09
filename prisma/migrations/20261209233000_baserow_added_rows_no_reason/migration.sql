-- 9 Dec 2026: a row that took a meeting over when the row that made it was deleted in Baserow (PR #82)
-- kept its old "already in Cadence" reason, so Settings showed "Added" beside it (production: row 455).
-- A row a meeting was made from carries no reason, as when the import makes it.
UPDATE "BaserowMeetingRow" SET "reason" = NULL, "problem" = false WHERE "status" = 'IMPORTED' AND "reason" IS NOT NULL;
