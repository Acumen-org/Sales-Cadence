-- Owner, 1 Dec 2026: a campaign may be for a Sales Portal event, before or after it. The id and phase are set
-- together or not at all; the name when it was known.
CREATE TYPE "CampaignEventPhase" AS ENUM ('PRE', 'POST');

ALTER TABLE "Campaign" ADD COLUMN "eventId" TEXT;
ALTER TABLE "Campaign" ADD COLUMN "eventPhase" "CampaignEventPhase";
ALTER TABLE "Campaign" ADD COLUMN "eventName" TEXT;
