-- 02_hardening.sql — security & performance hardening (safe to run more than once).
-- Run in the Supabase SQL Editor (or: psql "$DIRECT_URL" -f prisma/sql/02_hardening.sql),
-- then run:  npx prisma generate

-- 1) Token revocation: bumped on logout / password change / disable.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- 2) Missing indexes.
CREATE INDEX IF NOT EXISTS "Document_deletedAt_createdAt_idx" ON "Document" ("deletedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "Document_uploadedById_idx"        ON "Document" ("uploadedById");
CREATE INDEX IF NOT EXISTS "ActivityLog_userId_idx"           ON "ActivityLog" ("userId");
CREATE INDEX IF NOT EXISTS "Share_documentId_idx"             ON "Share" ("documentId");
-- Case-insensitive file-name lookup used on every upload (version detection).
CREATE INDEX IF NOT EXISTS "Document_lower_fileName_idx"      ON "Document" (lower("fileName"));

-- 3) Folder names: unique among ACTIVE folders only, including root folders.
--    Replaces the old @@unique([parentId, name]), which blocked re-creating a
--    deleted folder's name and did not apply to root folders (NULL parentId).
ALTER TABLE "Folder" DROP CONSTRAINT IF EXISTS "Folder_parentId_name_key";
DROP INDEX IF EXISTS "Folder_parentId_name_key";
CREATE INDEX IF NOT EXISTS "Folder_parentId_name_idx" ON "Folder" ("parentId", "name");

-- NOTE: this fails if two ACTIVE root folders already share a name.
-- Find them with:
--   SELECT name, COUNT(*) FROM "Folder"
--   WHERE "deletedAt" IS NULL GROUP BY COALESCE("parentId", ''), name HAVING COUNT(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS "Folder_active_parent_name_key"
  ON "Folder" (COALESCE("parentId", ''), "name")
  WHERE "deletedAt" IS NULL;
