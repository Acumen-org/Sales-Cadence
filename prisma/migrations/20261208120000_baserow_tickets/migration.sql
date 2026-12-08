-- Owner, 8 Dec 2026: a Baserow row Cadence cannot add, and a Baserow connection that stopped working,
-- become tickets for Biz Ops and admins instead of errors in Settings. Additive only: the first
-- pass after the deploy opens the tickets (a new enum value cannot be used in this transaction).
ALTER TYPE "TicketKind" ADD VALUE 'BASEROW_ROW';
ALTER TYPE "TicketKind" ADD VALUE 'BASEROW_CONNECTION';

ALTER TABLE "BaserowMeetingRow" ADD COLUMN "ticketId" TEXT;
CREATE UNIQUE INDEX "BaserowMeetingRow_ticketId_key" ON "BaserowMeetingRow"("ticketId");
ALTER TABLE "BaserowMeetingRow" ADD CONSTRAINT "BaserowMeetingRow_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE SET NULL ON UPDATE CASCADE;
