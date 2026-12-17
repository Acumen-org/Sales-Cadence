-- Who was there that Teams could not fill in becomes a ticket for Biz Ops (owner, 17 December 2026).
ALTER TYPE "TicketKind" ADD VALUE IF NOT EXISTS 'TEAMS_ATTENDANCE';
ALTER TABLE "Meeting" ADD COLUMN "teamsAttendanceTries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Meeting" ADD COLUMN "teamsAttendanceProblem" JSONB;
