-- Speed (3 Dec 2026): /api/version asks for the newest "updatedAt" of five tables, on every open
-- Home, Tasks, Activity and Cold outreach tab each minute and each time one of them opens. None had
-- an index on it, so every check read all five tables through: 340 to 650 ms on production, landing
-- on top of the page being opened. With an index the newest row is read directly. Additive and
-- idempotent; the previous release runs unchanged with them.
CREATE INDEX IF NOT EXISTS "Task_updatedAt_idx" ON "Task"("updatedAt");
CREATE INDEX IF NOT EXISTS "Enrollment_updatedAt_idx" ON "Enrollment"("updatedAt");
CREATE INDEX IF NOT EXISTS "NextAction_updatedAt_idx" ON "NextAction"("updatedAt");
CREATE INDEX IF NOT EXISTS "SandboxContact_updatedAt_idx" ON "SandboxContact"("updatedAt");
CREATE INDEX IF NOT EXISTS "CallLog_updatedAt_idx" ON "CallLog"("updatedAt");
