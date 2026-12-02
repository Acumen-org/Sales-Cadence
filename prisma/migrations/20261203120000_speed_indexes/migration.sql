-- Speed (3 Dec 2026): two reads every full page load and every live refresh makes had no index.
-- Additive and idempotent; the previous release runs unchanged with them.

-- The bell's unread count: inbound emails that arrived since the reader last looked. It read the
-- whole Touch table to find them.
CREATE INDEX IF NOT EXISTS "Touch_channel_direction_createdAt_idx" ON "Touch"("channel", "direction", "createdAt");

-- Post-call forms still waiting: the notice above every page, its count, and Home's "Forms waiting".
-- A handful of rows out of every call ever imported. Partial, so it lives only here (Prisma's
-- schema cannot describe it), as the partial unique indexes do.
CREATE INDEX IF NOT EXISTS "CallLog_form_waiting_idx" ON "CallLog"("formDueAt") WHERE "formDueAt" IS NOT NULL AND "formDoneAt" IS NULL AND "discardedAt" IS NULL;
