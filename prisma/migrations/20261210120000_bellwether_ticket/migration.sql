-- A problem Bellwether's background jobs cannot clear by themselves: one ticket for Biz Ops (owner, 8 Dec
-- 2026: errors become tickets). On its own, so the new value is committed before anything uses it.
ALTER TYPE "TicketKind" ADD VALUE IF NOT EXISTS 'BELLWETHER';
