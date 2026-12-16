-- 04_hybrid_search.sql — hybrid AI retrieval (full-text + fuzzy title match).
-- Safe to run more than once. Run in the Supabase SQL Editor.
--
-- The API detects these objects at runtime. Until this file is applied it
-- keeps using vector search + keyword matching (no errors, just a warning).
--
-- NOTE: "searchVector" is declared in schema.prisma as
--   searchVector Unsupported("tsvector")?
-- only so Prisma tooling doesn't drop it. Prisma can't express that it is a
-- GENERATED column; step 2 below repairs a plain column created by
-- `prisma db push` on a fresh database. Never `db push` an existing
-- database (it drops the indexes below) — see README.md.

-- 1) Trigram extension (typo-tolerant matching: "bitupoxi" → "BITUPOXY").
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2) Full-text vector on every chunk. 'simple' config: no English stemming,
--    so product codes, Hindi text and names are kept as-is. _ . / - are
--    turned into spaces first so 'MAK_BITUPOXY_TDS' indexes 'bitupoxy'.
--    A plain (non-generated) column — e.g. created by `prisma db push` on a
--    fresh database — is never filled, so it is replaced.
DO $
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'DocumentChunk'
      AND column_name = 'searchVector'
      AND is_generated = 'NEVER'
  ) THEN
    ALTER TABLE "DocumentChunk" DROP COLUMN "searchVector";
  END IF;
END $;

ALTER TABLE "DocumentChunk"
  ADD COLUMN IF NOT EXISTS "searchVector" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('simple', regexp_replace(coalesce("content", ''), '[_./-]+', ' ', 'g'))
  ) STORED;

CREATE INDEX IF NOT EXISTS "DocumentChunk_searchVector_idx"
  ON "DocumentChunk" USING gin ("searchVector");

-- 3) Fuzzy title / file-name lookups.
CREATE INDEX IF NOT EXISTS "Document_title_trgm_idx"
  ON "Document" USING gin (lower("title") gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "Document_fileName_trgm_idx"
  ON "Document" USING gin (lower("fileName") gin_trgm_ops);
