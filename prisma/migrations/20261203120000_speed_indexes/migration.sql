-- Speed (3 Dec 2026): the bell's unread count, read on every full page load and every live refresh,
-- looks for inbound emails that arrived since the reader last looked. It had no index to find them
-- by and read the whole Touch table. Additive and idempotent; the previous release runs unchanged
-- with it.
CREATE INDEX IF NOT EXISTS "Touch_channel_direction_createdAt_idx" ON "Touch"("channel", "direction", "createdAt");
