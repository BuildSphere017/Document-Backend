import { prisma } from "../config/prisma.js"
import { getAIProvider } from "./ai.provider.js"
import { extractText, chunkText } from "./extract.js"
import {
  chunkContextPrefix,
  tryExtractKeyFields,
  fieldsToColumns,
} from "./fields.js"
import { storage } from "../storage/supabase.storage.js"
import { env } from "../config/env.js"
import type { FileType } from "@prisma/client"

/**
 * Convert a JS number[] into a pgvector literal.
 *
 * Example:
 * [0.1, 0.2, 0.3]
 * becomes:
 * "[0.1,0.2,0.3]"
 */
function toVectorLiteral(
  embedding: number[]
): string {
  return `[${embedding.join(",")}]`
}

/**
 * Maximum amount of document text used for
 * generating the AI summary.
 *
 * IMPORTANT:
 * This does NOT limit document extraction.
 *
 * The complete document is still:
 * - extracted
 * - stored
 * - chunked
 * - embedded
 */
const SUMMARY_MAX_CHARS = 12000

/**
 * Number of chunks sent to the embedding
 * provider in one request.
 */
const EMBEDDING_BATCH_SIZE = 16

/**
 * Safety limit.
 *
 * Prevents an accidentally huge document from
 * creating an unlimited number of chunks.
 */
const MAX_CHUNKS_PER_DOCUMENT = 10000

/** Rows per multi-row INSERT (5 params each, well under Postgres' 65k limit). */
const INSERT_ROWS_PER_STATEMENT = 200

/** Max documents processed at the same time (OCR + AI is memory/CPU heavy). */
const PIPELINE_CONCURRENCY = 2

/* ------------------------------------------------------------------ */
/* In-process job queue                                                */
/* ------------------------------------------------------------------ */

const queue: string[] = []
const queued = new Set<string>()
const running = new Set<string>()
/** Documents re-requested while running (e.g. new version uploaded mid-run). */
const rerunRequested = new Set<string>()

/**
 * Queue a document for background processing.
 *
 * - At most PIPELINE_CONCURRENCY documents are processed at once.
 * - A document is never processed twice concurrently; if it is requested
 *   again while running, it is re-run once the current run finishes.
 * - Never throws and never produces an unhandled rejection.
 */
/**
 * Make extracted text safe to store in Postgres.
 * Some PDFs contain NUL (0x00) bytes and other control characters, which
 * Postgres rejects ("invalid byte sequence for encoding UTF8: 0x00") — that
 * made the whole document FAILED. Tabs and newlines are kept; lone UTF-16
 * surrogates (broken characters) are dropped too.
 */
export function sanitizeText(text: string): string {
  return text
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .trim()
}

export function enqueueDocumentProcessing(documentId: string): void {
  if (running.has(documentId)) {
    rerunRequested.add(documentId)
    return
  }

  if (queued.has(documentId)) return

  queued.add(documentId)
  queue.push(documentId)
  drainQueue()
}

function drainQueue(): void {
  while (running.size < PIPELINE_CONCURRENCY && queue.length > 0) {
    const documentId = queue.shift()!
    queued.delete(documentId)
    running.add(documentId)

    processDocument(documentId)
      .catch((err) => {
        console.error(
          `[pipeline] unexpected failure for ${documentId}:`,
          (err as Error)?.message ?? err
        )
      })
      .finally(() => {
        running.delete(documentId)

        if (rerunRequested.delete(documentId)) {
          enqueueDocumentProcessing(documentId)
        }

        drainQueue()
      })
  }
}

/**
 * On startup, re-queue documents left in PROCESSING by a previous
 * process (restart / deploy / crash). Jobs live in memory only, so
 * anything still PROCESSING at boot will never finish otherwise.
 */
export async function recoverStuckDocuments(): Promise<void> {
  try {
    const stuck = await prisma.document.findMany({
      where: { status: "PROCESSING", deletedAt: null },
      select: { id: true },
      orderBy: { updatedAt: "asc" },
    })

    if (stuck.length) {
      console.log(
        `[pipeline] re-queuing ${stuck.length} document(s) left in PROCESSING`
      )
    }

    for (const { id } of stuck) enqueueDocumentProcessing(id)
  } catch (err) {
    console.error(
      "[pipeline] could not recover stuck documents:",
      (err as Error).message
    )
  }
}

/**
 * Mark a document FAILED. Never throws.
 */
async function markFailed(documentId: string): Promise<void> {
  await prisma.document
    .update({
      where: { id: documentId },
      data: { status: "FAILED" },
    })
    .catch(() => {})
}

/**
 * Replace all chunks of a document atomically: old chunks are removed
 * and new ones inserted in one transaction, so search never sees a
 * half-indexed document.
 */
async function replaceChunks(
  documentId: string,
  rows: { chunkIndex: number; content: string; embedding: number[] }[]
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`
        DELETE FROM "DocumentChunk"
        WHERE "documentId" = ${documentId}
      `

      for (let i = 0; i < rows.length; i += INSERT_ROWS_PER_STATEMENT) {
        const slice = rows.slice(i, i + INSERT_ROWS_PER_STATEMENT)
        const params: unknown[] = []

        const values = slice
          .map((row) => {
            const p = params.length
            params.push(
              `chk_${documentId}_${row.chunkIndex}`,
              documentId,
              row.content,
              row.chunkIndex,
              toVectorLiteral(row.embedding)
            )
            return `($${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5}::vector, now())`
          })
          .join(",\n")

        // Values are bound as parameters; only placeholders are interpolated.
        await tx.$executeRawUnsafe(
          `INSERT INTO "DocumentChunk"
             ("id", "documentId", "content", "chunkIndex", "embedding", "createdAt")
           VALUES ${values}`,
          ...params
        )
      }
    },
    { timeout: 120_000, maxWait: 30_000 }
  )
}

/**
 * Full document AI processing pipeline:
 *
 * Storage download → text extraction → summary → chunking →
 * embeddings → atomic chunk replacement → READY
 *
 * Runs in the background via enqueueDocumentProcessing().
 * Never throws: every failure marks the document FAILED.
 */
export async function processDocument(
  documentId: string
): Promise<void> {
  try {
    await runPipeline(documentId)
  } catch (err) {
    console.error(
      `[pipeline] failed for ${documentId}:`,
      (err as Error)?.message ?? err
    )

    await markFailed(documentId)
  }
}

async function runPipeline(documentId: string): Promise<void> {
  const doc =
    await prisma.document.findUnique({
      where: {
        id: documentId,
      },
    })

  if (!doc || doc.deletedAt) {
    console.error(
      `[pipeline] document not found: ${documentId}`
    )
    return
  }

  const provider = env.ai.provider

  const hasAI =
    provider === "ollama" ||
    (provider === "gemini" && Boolean(env.ai.geminiApiKey)) ||
    (provider === "openai" && Boolean(env.ai.openaiApiKey))

  /**
   * If AI is not configured, don't break document uploading.
   * The document can still be found using normal metadata search.
   */
  if (!hasAI) {
    console.log(
      `[pipeline] AI not configured for ${documentId}; marking READY`
    )

    await prisma.document.update({
      where: { id: documentId },
      data: { status: "READY" },
    })

    return
  }

  await prisma.document.update({
    where: { id: documentId },
    data: { status: "PROCESSING" },
  })

  console.log(
    `[pipeline] starting ${documentId}: "${doc.title}"`
  )

  /* STEP 1 — download original file */
  const buffer =
    await storage.download(
      doc.storagePath
    )

  console.log(
    `[pipeline] downloaded ${documentId}: ${buffer.length} bytes`
  )

  /* STEP 2 — complete text extraction (PDF, scanned PDF, image, DOCX, XLSX) */
  const text = sanitizeText(
    await extractText(
      buffer,
      doc.fileType as FileType,
      doc.mimeType
    )
  )

  console.log(
    `[pipeline] extracted ${documentId}: ${text.length} characters`
  )

  /* STEP 3 — empty document: nothing to embed */
  if (!text) {
    await replaceChunks(documentId, [])

    await prisma.document.update({
      where: { id: documentId },
      data: {
        status: "READY",
        extractedText: "",
        summary: null,
        ...fieldsToColumns(null),
      },
    })

    console.log(
      `[pipeline] ${documentId}: no extractable text`
    )

    await createReadyNotification(
      doc.uploadedById,
      doc.title
    )

    return
  }

  const ai = getAIProvider()

  /* STEP 4 — summary (optional; failure is non-fatal) */
  let summary: string | undefined

  try {
    const generated =
      await ai.chat(
        `
You are a document summarization assistant for a company Document Management System.

Rules:
- Use ONLY the supplied document content.
- Never invent facts.
- Do not guess missing information.
- Do not add external information.
- Return plain text only.
- Keep the summary concise.
- Summarize the actual document, not the user's request.
- Mention important document purpose, subject, product/company name, dates, test information, specifications or conclusions when they are present.
        `.trim(),
        `
DOCUMENT CONTENT:

${text.slice(0, SUMMARY_MAX_CHARS)}
        `.trim()
      )

    if (generated?.trim()) {
      summary = generated.trim().slice(0, 1200)
    }

    console.log(
      `[pipeline] summary generated for ${documentId}`
    )
  } catch (err) {
    console.error(
      `[pipeline] summary failed for ${documentId}:`,
      (err as Error).message
    )
  }

  /* STEP 4b — structured key fields (optional; failure is non-fatal) */
  const { fields: keyFields, ok: fieldsOk } = await tryExtractKeyFields(
    text,
    doc.title,
    doc.fileName
  )

  if (!summary && keyFields?.summary) {
    summary = keyFields.summary
  }

  console.log(
    `[pipeline] ${documentId}: key fields ${keyFields ? `found (${keyFields.docKind ?? "?"})` : "not found"}`
  )

  /* STEP 5 — chunk the complete text */
  const chunks = chunkText(text)

  // Context line embedded with every chunk (not stored in chunk content),
  // so a row like "Qty | Rate" still matches "L&T PO" queries.
  const contextPrefix = chunkContextPrefix(doc.title, keyFields)

  console.log(
    `[pipeline] ${documentId}: ${chunks.length} chunks created`
  )

  if (chunks.length > MAX_CHUNKS_PER_DOCUMENT) {
    throw new Error(
      `Document generated ${chunks.length} chunks, exceeding safety limit of ${MAX_CHUNKS_PER_DOCUMENT}`
    )
  }

  /*
   * STEP 6 — embeddings.
   * Built in memory first; existing chunks stay searchable until the
   * atomic replacement below.
   */
  const rows: { chunkIndex: number; content: string; embedding: number[] }[] = []
  let skippedCount = 0

  for (
    let start = 0;
    start < chunks.length;
    start += EMBEDDING_BATCH_SIZE
  ) {
    const batch = chunks.slice(start, start + EMBEDDING_BATCH_SIZE)

    console.log(
      `[pipeline] ${documentId}: embedding chunks ${start + 1}-${start + batch.length}/${chunks.length}`
    )

    let embeddings: number[][] = []

    try {
      embeddings = await ai.embed(
        batch.map((content) => `${contextPrefix}\n${content}`)
      )
    } catch (err) {
      // AIProviderError is sanitised (no headers / API keys).
      console.error(
        `[pipeline] embedding batch failed for ${documentId}:`,
        (err as Error).message
      )

      skippedCount += batch.length
      continue
    }

    batch.forEach((content, j) => {
      const embedding = embeddings?.[j]

      if (!embedding || embedding.length === 0) {
        skippedCount++
        return
      }

      rows.push({ chunkIndex: start + j, content, embedding })
    })
  }

  /*
   * Nothing could be embedded → the document is not searchable by AI.
   * Mark FAILED so it can be reprocessed, instead of a misleading READY.
   * Existing chunks (from a previous successful run) are left in place.
   */
  if (rows.length === 0) {
    await prisma.document.update({
      where: { id: documentId },
      data: {
        status: "FAILED",
        extractedText: text,
        summary,
        ...fieldsToColumns(keyFields, fieldsOk),
      },
    })

    console.error(
      `[pipeline] ${documentId}: all ${chunks.length} chunks failed to embed; marked FAILED`
    )

    return
  }

  /* STEP 7 — atomically replace chunks */
  await replaceChunks(documentId, rows)

  /* STEP 8 — store complete text and mark READY */
  await prisma.document.update({
    where: { id: documentId },
    data: {
      status: "READY",
      extractedText: text,
      summary,
      ...fieldsToColumns(keyFields, fieldsOk),
    },
  })

  await createReadyNotification(
    doc.uploadedById,
    doc.title
  )

  console.log(
    `[pipeline] processed ${documentId}: ${rows.length} chunks embedded, ${skippedCount} skipped, ${text.length} characters stored`
  )
}

/**
 * Create "Document ready" notification.
 *
 * Notification failure should never make the
 * document processing fail.
 */
async function createReadyNotification(
  userId: string,
  title: string
): Promise<void> {
  await prisma.notification
    .create({
      data: {
        userId,
        title: "Document ready",
        body: `"${title}" has been processed and is now searchable with AI.`,
        type: "info",
        link: "/documents",
      },
    })
    .catch(
      (err) => {
        console.error(
          "[pipeline] notification failed:",
          (err as Error).message
        )
      }
    )
}