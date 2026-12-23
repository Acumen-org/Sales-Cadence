-- Guests who are note-taking apps spelling their name with look-alike letters (24 Dec 2026): the
-- Teams attendance fill let "Bаrry'ѕ Nоtеtаkеr" (Cyrillic a, s, o, e) through. Only guests with no
-- address, user or CRM person whose name changes when its look-alikes are read as Latin, and then
-- reads as a note-taking app by the rule in src/lib/meetings/teams-attendance.ts (isNotetaker).
DELETE FROM "MeetingAttendee" a
WHERE a."userId" IS NULL AND a."personId" IS NULL AND a."email" IS NULL AND a."prospect" = false
  AND a."name" IS NOT NULL
  AND translate(a."name", 'аеорсухѕіјԁһӏԛԝАВЕКМНОРСТХЅІЈαοριΑΒΕΖΗΙΚΜΝΟΡΤΥΧ', 'aeopcyxsijdhlqwABEKMHOPCTXSIJaopiABEZHIKMNOPTYX') <> a."name"
  AND translate(a."name", 'аеорсухѕіјԁһӏԛԝАВЕКМНОРСТХЅІЈαοριΑΒΕΖΗΙΚΜΝΟΡΤΥΧ', 'aeopcyxsijdhlqwABEKMHOPCTXSIJaopiABEZHIKMNOPTYX') ~* '(note[[:space:]-]?taker|read\.ai|fireflies|otter\.ai|fathom|tl;?dv|meetgeek|bluedot|meeting notes|recorder\y|\ybot\y)';
