-- 03_document_fields.sql — structured key fields on documents (safe to run more than once).
-- Run in the Supabase SQL Editor BEFORE deploying the code that uses these columns
-- (or: psql "$DIRECT_URL" -f prisma/sql/03_document_fields.sql), then: npx prisma generate
--
-- Filled by the processing pipeline (src/ai/fields.ts). Existing documents can be
-- filled with: npx tsx scripts/backfill-fields.ts

ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "fields"            JSONB;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "docKind"           TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "partyName"         TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "referenceNumber"   TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "documentDate"      DATE;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "amount"            DOUBLE PRECISION;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "currency"          TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "fieldsExtractedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Document_docKind_idx"         ON "Document" ("docKind");
CREATE INDEX IF NOT EXISTS "Document_referenceNumber_idx" ON "Document" ("referenceNumber");
CREATE INDEX IF NOT EXISTS "Document_documentDate_idx"    ON "Document" ("documentDate");
CREATE INDEX IF NOT EXISTS "Document_amount_idx"          ON "Document" ("amount");
-- Case-insensitive party lookups ("L&T", "larsen").
CREATE INDEX IF NOT EXISTS "Document_lower_partyName_idx" ON "Document" (lower("partyName"));
-- Lets the backfill script find documents that still need fields.
CREATE INDEX IF NOT EXISTS "Document_fieldsExtractedAt_idx" ON "Document" ("fieldsExtractedAt");
