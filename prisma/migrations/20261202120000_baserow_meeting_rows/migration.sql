-- Owner, 2 Dec 2026: meetings added from the Baserow table an n8n workflow fills. One row here per
-- Baserow row Cadence has looked at: where it stands, why, and the meeting made from it.
CREATE TYPE "BaserowRowStatus" AS ENUM ('WAITING', 'IMPORTED', 'DUPLICATE', 'SKIPPED');

CREATE TABLE "BaserowMeetingRow" (
    "tableId" INTEGER NOT NULL,
    "rowId" INTEGER NOT NULL,
    "status" "BaserowRowStatus" NOT NULL DEFAULT 'WAITING',
    "reason" TEXT,
    "problem" BOOLEAN NOT NULL DEFAULT false,
    "title" TEXT,
    "meetingId" TEXT,
    "notifiedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastCheckedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BaserowMeetingRow_pkey" PRIMARY KEY ("tableId","rowId")
);
CREATE INDEX "BaserowMeetingRow_tableId_status_rowId_idx" ON "BaserowMeetingRow"("tableId", "status", "rowId");
CREATE INDEX "BaserowMeetingRow_meetingId_idx" ON "BaserowMeetingRow"("meetingId");
ALTER TABLE "BaserowMeetingRow" ADD CONSTRAINT "BaserowMeetingRow_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE SET NULL ON UPDATE CASCADE;
