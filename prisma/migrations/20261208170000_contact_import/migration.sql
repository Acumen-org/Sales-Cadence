-- Import contacts with Cadence AI (owner, 8 Dec 2026): one row per import while its window is open.
CREATE TABLE "ContactImport" (
    "id" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'READING',
    "fileName" TEXT NOT NULL,
    "fileKind" TEXT NOT NULL,
    "source" TEXT,
    "mediaType" TEXT,
    "podId" TEXT,
    "forCampaign" BOOLEAN NOT NULL DEFAULT false,
    "progress" JSONB,
    "rows" JSONB,
    "notes" JSONB,
    "error" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "result" JSONB,
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContactImport_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ContactImport_createdById_createdAt_idx" ON "ContactImport"("createdById", "createdAt");
CREATE INDEX "ContactImport_status_updatedAt_idx" ON "ContactImport"("status", "updatedAt");
