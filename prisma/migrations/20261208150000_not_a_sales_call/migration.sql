-- "Not a sales call" (owner, 8 Dec 2026): a call that is not outreach at all, out of every count.
ALTER TABLE "CallLog" ADD COLUMN "notSalesCall" BOOLEAN NOT NULL DEFAULT false;
