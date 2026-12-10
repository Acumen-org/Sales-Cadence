-- The post-call form's questions (owner, 9 December 2026). Additive: forms filed before keep nulls.
ALTER TABLE "CallForm" ADD COLUMN "whoAnswered" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "gatekeeperDid" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "reach" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "ending" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "noReasons" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "CallForm" ADD COLUMN "theirWords" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "calledBecause" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "custodian" TEXT;
ALTER TABLE "CallForm" ADD COLUMN "gatekeeperName" TEXT;
