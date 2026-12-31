-- The entries the 30 December 2026 run left on the suppression list (owner, 31 Dec 2026: clean them up).
-- An automation marked 1,099 CRM people Do not contact through Bellwether by mistake. Everyone was undone
-- that day; what is left are addresses and record ids no person in Cadence holds, which would still refuse
-- those people if they were ever added. Only that run's: each request logged `suppress_received` once its
-- entries were written, so the first one after an entry says who sent it. Bellwether's own marks are in
-- Bellwether and are not touched. Every other entry stays, those of other days and senders included.
WITH gone AS (
  DELETE FROM "Suppression" s
  WHERE s."source" = 'bellwether'
    AND s."createdAt" >= TIMESTAMP '2026-12-30 10:20:00' AND s."createdAt" < TIMESTAMP '2026-12-30 15:30:00'
    AND (
      SELECT a."actorLabel" FROM "AuditLog" a
      WHERE a."entityType" = 'bellwether' AND a."action" = 'suppress_received' AND a."createdAt" >= s."createdAt"
      ORDER BY a."createdAt" LIMIT 1
    ) = 'bellwether:api:seo pod n8n'
  RETURNING s."id"
)
INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "actorType", "actorLabel", "details", "createdAt")
SELECT gen_random_uuid()::text, 'settings', 'suppression', 'suppression_cleaned', 'SYSTEM', 'Cadence (release migration)',
       jsonb_build_object('migration', '20261231120000_bellwether_marks_30dec', 'removed', count(*), 'why', 'Left by the bulk Do not contact of 30 December 2026.'),
       now() AT TIME ZONE 'UTC'
FROM gone HAVING count(*) > 0;
