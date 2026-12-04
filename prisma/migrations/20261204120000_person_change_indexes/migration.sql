-- Accounts' kept figures ask "what changed?" on every request: the newest CRM change and the
-- newest deletion of a person. Each is the end of an index now, not a pass over the table.
CREATE INDEX IF NOT EXISTS "PersonCache_twentyUpdatedAt_idx" ON "PersonCache"("twentyUpdatedAt");
CREATE INDEX IF NOT EXISTS "PersonCache_deletedAt_idx" ON "PersonCache"("deletedAt");
