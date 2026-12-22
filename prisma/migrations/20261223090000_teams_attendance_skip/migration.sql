-- Who the meeting form filled in from Teams and was taken off before saving stays off (owner, 23 December 2026).
ALTER TABLE "Meeting" ADD COLUMN "teamsAttendanceSkip" JSONB;
