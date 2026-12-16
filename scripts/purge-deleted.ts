/**
 * Remove the stored files of documents that were soft-deleted long ago.
 *
 *   npm run purge:deleted                         # dry run, deleted > 30 days ago
 *   npm run purge:deleted -- --days 90            # dry run, deleted > 90 days ago
 *   npm run purge:deleted -- --days 90 --confirm  # actually delete the files
 *
 * Deleting a document in the app only sets `deletedAt` (and drops its AI
 * chunks); its files stay in Supabase Storage. There is no restore in the
 * app, so after a grace period those files are dead weight. This script
 * removes, for every document deleted more than N days ago, its current
 * file and every archived version file. Database rows are kept (audit
 * history, activity log targets).
 *
 * Without --confirm nothing is deleted: the files that would be removed
 * are only listed. A path still referenced by an ACTIVE document or one of
 * its versions is never removed. Safe to run again: already-removed
 * objects are simply not found.
 */
import "dotenv/config"
import { prisma } from "../src/config/prisma.js"
import { storage } from "../src/storage/supabase.storage.js"

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i !== -1 ? process.argv[i + 1] : undefined
}

// --days N, or a bare number (npm run purge:deleted -- 90). Default 30.
const days = Number(
  argValue("--days") ?? process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 30,
)
// Dry run unless --confirm is given (an explicit --dry-run always wins).
const confirm =
  process.argv.includes("--confirm") && !process.argv.includes("--dry-run")
const BATCH = 100

async function main() {
  if (!Number.isFinite(days) || days < 1) {
    console.error("[purge] --days must be a number >= 1")
    process.exitCode = 1
    return
  }

  if (confirm && !storage.enabled) {
    console.error("[purge] Supabase Storage is not configured. Nothing done.")
    process.exitCode = 1
    return
  }

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

  const docs = await prisma.document.findMany({
    where: { deletedAt: { not: null, lt: cutoff } },
    select: {
      id: true,
      title: true,
      storagePath: true,
      deletedAt: true,
      versions: { select: { storagePath: true } },
    },
    orderBy: { deletedAt: "asc" },
  })

  const candidates = new Set<string>()
  for (const d of docs) {
    candidates.add(d.storagePath)
    for (const v of d.versions) candidates.add(v.storagePath)
  }

  // Never remove a file an active document (or its history) still uses.
  const paths = [...candidates]
  const [activeDocs, activeVersions] = await Promise.all([
    prisma.document.findMany({
      where: { deletedAt: null, storagePath: { in: paths } },
      select: { storagePath: true },
    }),
    prisma.documentVersion.findMany({
      where: { storagePath: { in: paths }, document: { deletedAt: null } },
      select: { storagePath: true },
    }),
  ])
  const inUse = new Set(
    [...activeDocs, ...activeVersions].map((r) => r.storagePath),
  )
  const toRemove = paths.filter((p) => !inUse.has(p))

  console.log(
    `[purge] ${docs.length} document(s) deleted before ${cutoff.toISOString()} (> ${days} days ago)`,
  )
  console.log(
    `[purge] ${toRemove.length} file(s) to remove` +
      (inUse.size ? `, ${inUse.size} skipped (still used by an active document)` : ""),
  )

  if (!confirm) {
    for (const d of docs) {
      console.log(`  - ${d.title} (${d.id}), deleted ${d.deletedAt?.toISOString()}`)
    }
    for (const p of toRemove) console.log(`    ${p}`)
    console.log("\n[purge] Dry run — nothing deleted. Re-run with --confirm to delete these files.")
    return
  }

  let removed = 0
  let failed = 0
  for (let i = 0; i < toRemove.length; i += BATCH) {
    const batch = toRemove.slice(i, i + BATCH)
    try {
      await storage.remove(batch)
      removed += batch.length
      console.log(`[purge] removed ${removed}/${toRemove.length}`)
    } catch (err) {
      failed += batch.length
      console.error(`[purge] batch failed:`, (err as Error)?.message ?? err)
    }
  }

  console.log(`[purge] done: ${removed} removed, ${failed} failed`)
  if (failed) process.exitCode = 1
}

main()
  .catch((err) => {
    console.error("[purge] fatal:", (err as Error)?.message ?? err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
