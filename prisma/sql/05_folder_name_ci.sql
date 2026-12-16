-- 05_folder_name_ci.sql — make active-folder name uniqueness case-insensitive.
-- Safe to run more than once. Run in the Supabase SQL Editor (or:
-- psql "$DIRECT_URL" -f prisma/sql/05_folder_name_ci.sql). Requires 02_hardening.sql.
--
-- 02_hardening.sql created "Folder_active_parent_name_key" on
-- (COALESCE("parentId", ''), "name"), which is case-sensitive, while the API
-- (src/services/folder.service.ts) treats "Invoices" and "invoices" as the
-- same name. This replaces it with the same index on lower("name").
--
-- NOTE: this fails if two ACTIVE folders under the same parent differ only in
-- case. Find them with:
--   SELECT COALESCE("parentId", '') AS parent, lower(name), COUNT(*) FROM "Folder"
--   WHERE "deletedAt" IS NULL GROUP BY 1, 2 HAVING COUNT(*) > 1;
-- Rename one of each pair, then run this file again.

BEGIN;

DROP INDEX IF EXISTS "Folder_active_parent_name_key";

CREATE UNIQUE INDEX IF NOT EXISTS "Folder_active_parent_lower_name_key"
  ON "Folder" (COALESCE("parentId", ''), lower("name"))
  WHERE "deletedAt" IS NULL;

COMMIT;
