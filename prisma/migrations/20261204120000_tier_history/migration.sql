-- Tier history (owner, 4 Dec 2026): Reports > Tier changes lists which contacts changed tier, from
-- what to what, and when. Cadence kept only the tier as it is now, so this adds the record.

CREATE TABLE "TierChange" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "fromTier" TEXT,
    "toTier" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TierChange_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TierChange_changedAt_idx" ON "TierChange"("changedAt");
CREATE INDEX "TierChange_personId_changedAt_idx" ON "TierChange"("personId", "changedAt");

ALTER TABLE "TierChange" ADD CONSTRAINT "TierChange_personId_fkey" FOREIGN KEY ("personId") REFERENCES "PersonCache"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- From now on the database records every change itself, whichever code path refreshed the person
-- (webhook, nightly re-read, full sync). An insert is a contact's first sync, never a change.
CREATE FUNCTION cadence_record_tier_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "TierChange" ("id", "personId", "fromTier", "toTier", "changedAt", "source")
  VALUES (gen_random_uuid()::text, NEW."id", OLD."tier", NEW."tier", COALESCE(NEW."twentyUpdatedAt", now() AT TIME ZONE 'UTC'), 'sync');
  RETURN NEW;
END
$$;

CREATE TRIGGER "PersonCache_tier_change"
AFTER UPDATE OF "tier" ON "PersonCache"
FOR EACH ROW WHEN (OLD."tier" IS DISTINCT FROM NEW."tier")
EXECUTE FUNCTION cadence_record_tier_change();

-- The weeks before: every stored CRM version of a person (ActivityEvent keeps about 120 days), in
-- order. Where a version's tier differs from the version before it, that is a change. A person's
-- first stored version has nothing to compare with, so it is never counted as one.
INSERT INTO "TierChange" ("id", "personId", "fromTier", "toTier", "changedAt", "source")
SELECT gen_random_uuid()::text, v."pid", v."prev", v."tier", v."at", 'crm_history'
FROM (
  SELECT
    e."externalId" AS "pid",
    COALESCE(e."externalUpdatedAt", e."receivedAt") AS "at",
    NULLIF(e."payload"->>'tier', '') AS "tier",
    LAG(NULLIF(e."payload"->>'tier', '')) OVER w AS "prev",
    ROW_NUMBER() OVER w AS "n"
  FROM "ActivityEvent" e
  WHERE e."objectType" = 'person' AND e."payload" ? 'tier'
  WINDOW w AS (PARTITION BY e."externalId" ORDER BY COALESCE(e."externalUpdatedAt", e."receivedAt"), e."receivedAt", e."id")
) v
WHERE v."n" > 1
  AND v."prev" IS DISTINCT FROM v."tier"
  AND EXISTS (SELECT 1 FROM "PersonCache" p WHERE p."id" = v."pid");

-- Since when the record is complete: the oldest stored CRM version of a person, or now when there is
-- none. Reports says "recorded since" this day, so a period reaching further back is not read as quiet.
INSERT INTO "Setting" ("key", "value", "updatedAt")
SELECT
  'tierHistorySince',
  to_jsonb(to_char(COALESCE(
    (SELECT MIN(COALESCE(e."externalUpdatedAt", e."receivedAt")) FROM "ActivityEvent" e WHERE e."objectType" = 'person' AND e."payload" ? 'tier'),
    now() AT TIME ZONE 'UTC'
  ), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
  CURRENT_TIMESTAMP
ON CONFLICT ("key") DO NOTHING;
