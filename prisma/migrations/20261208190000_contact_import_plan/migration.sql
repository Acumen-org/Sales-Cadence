-- Import contacts: the owners chosen at confirm, kept while the contacts are added after the answer.
ALTER TABLE "ContactImport" ADD COLUMN "plan" JSONB;
