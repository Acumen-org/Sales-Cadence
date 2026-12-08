-- Cadence AI could not read an imported file: one ticket for Biz Ops (owner, 8 Dec 2026). On its own, so
-- the new value is committed before anything uses it.
ALTER TYPE "TicketKind" ADD VALUE IF NOT EXISTS 'AI_IMPORT';
