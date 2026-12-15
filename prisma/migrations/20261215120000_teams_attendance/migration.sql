-- Who was there, filled in from the Teams attendance list of a meeting's recording (owner, 15 December 2026).
ALTER TABLE "Meeting" ADD COLUMN "teamsAttendanceAt" TIMESTAMP(3);
ALTER TABLE "Meeting" ADD COLUMN "teamsAttendanceUrl" TEXT;
ALTER TABLE "Meeting" ADD COLUMN "teamsAttendanceTriedAt" TIMESTAMP(3);

-- tbt.ai is one of our own domains too (owner, 15 December 2026).
UPDATE "Setting"
SET "value" = jsonb_set("value", '{internalDomains}', ("value"->'internalDomains') || '["tbt.ai"]'::jsonb), "updatedAt" = now()
WHERE "key" = 'rules'
  AND jsonb_typeof("value"->'internalDomains') = 'array'
  AND NOT ("value"->'internalDomains' @> '["tbt.ai"]'::jsonb);
