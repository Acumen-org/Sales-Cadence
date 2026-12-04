-- Reports keeps figures until something they count changes; the newest contact sync is one of the
-- things it checks on every click, so it is read from an index, not by scanning every contact.
CREATE INDEX "PersonCache_syncedAt_idx" ON "PersonCache"("syncedAt");
