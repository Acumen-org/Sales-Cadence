-- People sort by name with letters first (4 Dec 2026): leading punctuation is not part of a name,
-- and a "name" that starts with a digit sorts with the nameless, last. Same rule as personSortKey().
UPDATE "PersonCache" p
SET "sortName" = CASE WHEN s.k ~ '^[[:alpha:]]' THEN s.k ELSE NULL END
FROM (
  SELECT id, regexp_replace(lower(regexp_replace(trim(both from "firstName" || ' ' || "lastName"), '\s+', ' ', 'g')), '^[^[:alnum:]]+', '') AS k
  FROM "PersonCache"
) s
WHERE s.id = p.id AND p."sortName" IS DISTINCT FROM (CASE WHEN s.k ~ '^[[:alpha:]]' THEN s.k ELSE NULL END);
