/**
 * Backfill structured key fields (party, reference number, date, amount…)
 * for existing documents that were processed before fields existed.
 *
 *   npx tsx scripts/backfill-fields.ts               # all pending documents
 *   npx tsx scripts/backfill-fields.ts --limit 50    # at most 50 this run
 *   npx tsx scripts/backfill-fields.ts --delay 2000  # ms between AI calls
 *   npx tsx scripts/backfill-fields.ts --dry-run     # show what would run
 *
 * Resumable: a document is done once `fieldsExtractedAt` is set, so you can
 * stop (Ctrl+C) and run again. Uses the stored extracted text only (no file
 * downloads, no re-embedding). To also rebuild table-aware text and chunk
 * embeddings, re-process the document from the UI instead.
 *
 * Requires prisma/sql/03_document_fields.sql to have been run first.
 */
import "dotenv/config"
import { prisma } from "../src/config/prisma.js"
import { env } from "../src/config/env.js"
import { fieldsToColumns, tryExtractKeyFields } from "../src/ai/fields.js"

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i !== -1 ? process.argv[i + 1] : undefined
}

const limit = Number(argValue("--limit") ?? Infinity)
const delayMs = Math.max(0, Number(argValue("--delay") ?? 1500))
const dryRun = process.argv.includes("--dry-run")

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let stopping = false
process.on("SIGINT", () => {
  if (stopping) process.exit(130)
  stopping = true
  console.log("\nStopping after the current document… (Ctrl+C again to force)")
})

async function main() {
  const aiConfigured =
    env.ai.provider === "ollama" ||
    (env.ai.provider === "gemini" && Boolean(env.ai.geminiApiKey)) ||
    (env.ai.provider === "openai" && Boolean(env.ai.openaiApiKey))

  if (!aiConfigured) {
    // Otherwise every document would be marked "done" with no fields.
    console.error(
      `[backfill] AI provider "${env.ai.provider}" is not configured (missing API key). Nothing done.`,
    )
    process.exitCode = 1
    return
  }

  // Documents whose AI call failed this run; skipped until the next run.
  const retryLater: string[] = []

  const where = {
    deletedAt: null,
    status: "READY" as const,
    fieldsExtractedAt: null,
  }

  const pending = await prisma.document.count({ where })
  const target = Math.min(pending, limit)

  console.log(
    `[backfill] ${pending} document(s) need key fields; processing ${target}${dryRun ? " (dry run)" : ""}`,
  )

  let done = 0
  let found = 0
  let failed = 0

  while (!stopping && done < target) {
    // Small pages; finished rows drop out of the WHERE, so no offset needed.
    const batch = await prisma.document.findMany({
      where: retryLater.length ? { ...where, id: { notIn: retryLater } } : where,
      select: { id: true, title: true, fileName: true, extractedText: true },
      orderBy: { createdAt: "desc" },
      take: Math.min(20, target - done),
    })

    if (batch.length === 0) break

    for (const doc of batch) {
      if (stopping || done >= target) break

      done++
      const label = `[backfill] ${done}/${target} "${doc.title}"`

      if (dryRun) {
        console.log(`${label} — would extract`)
        continue
      }

      try {
        const text = doc.extractedText ?? ""
        const { fields, ok } = await tryExtractKeyFields(
          text,
          doc.title,
          doc.fileName,
        )

        if (!ok) {
          // AI call failed (rate limit / network): leave it pending.
          failed++
          retryLater.push(doc.id)
          console.warn(`${label} — AI call failed, will retry next run`)
          await sleep(delayMs * 2)
          continue
        }

        await prisma.document.update({
          where: { id: doc.id },
          data: fieldsToColumns(fields),
        })

        if (fields) found++

        console.log(
          `${label} — ${fields ? `${fields.docKind ?? "?"}${fields.partyName ? ` · ${fields.partyName}` : ""}${fields.referenceNumber ? ` · ${fields.referenceNumber}` : ""}` : "no fields"}`,
        )
      } catch (err) {
        failed++
        retryLater.push(doc.id)
        console.error(`${label} — failed:`, (err as Error).message)
      }

      if (calledAi(doc.extractedText)) await sleep(delayMs)
    }

    // In dry-run nothing changes, so stop after one listing.
    if (dryRun) break
  }

  console.log(
    `[backfill] finished: ${done} processed, ${found} with fields, ${failed} failed${stopping ? " (stopped early — run again to resume)" : ""}`,
  )
}

/** Only wait between documents that actually called the AI. */
function calledAi(text: string | null): boolean {
  return Boolean(text && text.trim())
}

main()
  .catch((err) => {
    console.error("[backfill] fatal:", (err as Error).message)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
