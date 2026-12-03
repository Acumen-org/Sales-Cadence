-- Until 3 December 2026 a meeting was marked "asked for its Teams transcript" even when Cadence was
-- not allowed to ask Microsoft at all. No ask had been answered by then, so every such mark is
-- cleared and each recording without a timed transcript is asked once.
ALTER TABLE "Meeting" ADD COLUMN "transcriptRefusedAt" TIMESTAMP(3);

UPDATE "Meeting" SET "transcriptTriedAt" = NULL WHERE "transcriptTriedAt" IS NOT NULL AND ("transcript" IS NULL OR "transcriptFormat" = 'text');
