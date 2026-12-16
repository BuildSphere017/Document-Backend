/**
 * Apply the hand-written SQL in prisma/sql/ to the database, in file-name
 * order (01, 02, 03_ai_feedback, 03_document_fields, 04, 05, …).
 *
 *   npm run db:apply-sql                 # all files
 *   npm run db:apply-sql -- 05           # only files whose name starts with "05"
 *
 * Every file is idempotent (IF EXISTS / IF NOT EXISTS), so re-running is
 * safe. Uses DIRECT_URL (direct connection) when set, else DATABASE_URL,
 * via `prisma db execute`. This replaces `prisma migrate dev`, which must
 * NOT be used on this database: see README.md ("Database schema").
 */
import "dotenv/config"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sqlDir = path.join(root, "prisma", "sql")
const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js")

const only = process.argv[2]
const url = process.env.DIRECT_URL || process.env.DATABASE_URL

if (!url) {
  console.error("[apply-sql] Set DIRECT_URL or DATABASE_URL first.")
  process.exit(1)
}

const files = readdirSync(sqlDir)
  .filter((f) => f.endsWith(".sql"))
  .filter((f) => !only || f.startsWith(only))
  .sort()

if (!files.length) {
  console.error("[apply-sql] No matching SQL files.")
  process.exit(1)
}

for (const file of files) {
  console.log(`[apply-sql] ${file}`)
  const result = spawnSync(
    process.execPath,
    [prismaCli, "db", "execute", "--url", url, "--file", path.join(sqlDir, file)],
    { stdio: "inherit", cwd: root },
  )
  if (result.status !== 0) {
    console.error(`[apply-sql] ${file} failed — stopping. Fix it and run again.`)
    process.exit(result.status ?? 1)
  }
}

console.log(`[apply-sql] done (${files.length} file(s)).`)
