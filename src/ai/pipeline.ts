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
import type { FileType, Prisma } from "@prisma/client"
import { envMs, TimeoutError } from "./timeout.js"
import { clipToSentence, SUMMARY_MAX_CHARS_STORED } from "../utils/text.js"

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

/**
 * Overall time limit per document job (env PIPELINE_JOB_TIMEOUT_MS,
 * default 10 min), so one hung OCR / provider call can't block the queue.
 */
const PIPELINE_JOB_TIMEOUT_MS = envMs("PIPELINE_JOB_TIMEOUT_MS", 10 * 60_000)

/**
 * A PROCESSING document untouched for this long is considered abandoned
 * (crashed / restarted instance) and may be claimed by another process.
 * Always longer than the job time limit, so a live job is never stolen.
 */
const STALE_PROCESSING_MS = Math.max(
  15 * 60_000,
  PIPELINE_JOB_TIMEOUT_MS + 5 * 60_000
)

/** How often abandoned PROCESSING documents are looked for after boot. */
const RECOVERY_INTERVAL_MS = 5 * 60_000

/**
 * A locally enqueued document may be claimed when nobody touched it after
 * it was enqueued (plus clock slack between app instances).
 */
const LOCAL_CLAIM_SLACK_MS = 60_000

/** Embedding requests in flight at once for one document. */
const EMBEDDING_CONCURRENCY = 2

/** Attempts per embedding batch (on top of the provider's own retries). */
const EMBEDDING_BATCH_ATTEMPTS = 3

/* ------------------------------------------------------------------ */
/* In-process job queue                                                */
/* ------------------------------------------------------------------ */

/** How a queued job may claim its document (see claimDocument). */
type Claim =
  | { kind: "local"; enqueuedAt: number }
  | { kind: "recover" }

const queue: string[] = []
const queued = new Set<string>()
const claims = new Map<string, Claim>()
const running = new Set<string>()
/** Documents re-requested while running (e.g. new version uploaded mid-run). */
const rerunRequested = new Set<string>()
/** Promises of the jobs currently running (for drainPipeline). */
const activeJobs = new Set<Promise<void>>()

let accepting = true
let recoveryTimer: ReturnType<typeof setInterval> | null = null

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

/**
 * Queue a document for background processing.
 *
 * - At most PIPELINE_CONCURRENCY documents are processed at once.
 * - A document is never processed twice concurrently; if it is requested
 *   again while running, it is re-run once the current run finishes.
 * - Each job first claims the document atomically in the database, so two
 *   instances never process the same document (see claimDocument).
 * - Never throws and never produces an unhandled rejection.
 */
export function enqueueDocumentProcessing(documentId: string): void {
  enqueue(documentId, { kind: "local", enqueuedAt: Date.now() })
}

function enqueue(documentId: string, claim: Claim): void {
  if (!accepting) {
    // Shutting down: the document stays PROCESSING and is recovered later.
    console.warn(
      `[pipeline] not accepting jobs (shutting down); ${documentId} left for recovery`
    )
    return
  }

  if (running.has(documentId)) {
    if (claim.kind === "local") rerunRequested.add(documentId)
    return
  }

  if (queued.has(documentId)) {
    // An explicit request wins over a recovery claim.
    if (claim.kind === "local") claims.set(documentId, claim)
    return
  }

  queued.add(documentId)
  claims.set(documentId, claim)
  queue.push(documentId)
  drainQueue()
}

function drainQueue(): void {
  while (
    accepting &&
    running.size < PIPELINE_CONCURRENCY &&
    queue.length > 0
  ) {
    const documentId = queue.shift()!
    const claim =
      claims.get(documentId) ?? { kind: "local", enqueuedAt: Date.now() }

    queued.delete(documentId)
    claims.delete(documentId)
    running.add(documentId)

    const job = runJob(documentId, claim)
      .catch((err) => {
        console.error(
          `[pipeline] unexpected failure for ${documentId}:`,
          (err as Error)?.message ?? err
        )
      })
      .finally(() => {
        running.delete(documentId)
        activeJobs.delete(job)

        if (rerunRequested.delete(documentId)) {
          enqueueDocumentProcessing(documentId)
        }

        drainQueue()
      })

    activeJobs.add(job)
  }
}

/** Claim the document, then process it. */
async function runJob(documentId: string, claim: Claim): Promise<void> {
  let claimed = false

  try {
    claimed = await claimDocument(documentId, claim)
  } catch (err) {
    console.error(
      `[pipeline] could not claim ${documentId}:`,
      (err as Error)?.message ?? err
    )
    return
  }

  if (!claimed) {
    console.log(
      `[pipeline] skipping ${documentId}: deleted or being processed elsewhere`
    )
    return
  }

  await processDocument(documentId)
}

/**
 * Atomically claim a document for processing (single UPDATE … WHERE):
 * sets PROCESSING and bumps updatedAt, but only when the document isn't
 * deleted and is not PROCESSING by someone else.
 *
 * - local (this process just set PROCESSING and enqueued it): claimable
 *   unless another process touched it after we enqueued it.
 * - recover (boot / periodic recovery): only when the PROCESSING state is
 *   stale (updatedAt older than STALE_PROCESSING_MS).
 */
async function claimDocument(
  documentId: string,
  claim: Claim
): Promise<boolean> {
  const cutoff =
    claim.kind === "local"
      ? new Date(claim.enqueuedAt + LOCAL_CLAIM_SLACK_MS)
      : new Date(Date.now() - STALE_PROCESSING_MS)

  const { count } = await prisma.document.updateMany({
    where: {
      id: documentId,
      deletedAt: null,
      OR: [
        { status: { not: "PROCESSING" } },
        { updatedAt: { lte: cutoff } },
      ],
    },
    data: {
      status: "PROCESSING",
      updatedAt: new Date(),
    },
  })

  return count === 1
}

/**
 * Re-queue documents left in PROCESSING by a crashed / restarted process.
 * Jobs live in memory only, so they would never finish otherwise. Only
 * stale ones (not touched for STALE_PROCESSING_MS) are taken, so documents
 * another live instance is processing are left alone; the scan repeats
 * every RECOVERY_INTERVAL_MS to pick up documents that become stale later.
 */
export async function recoverStuckDocuments(): Promise<void> {
  await scanForStuckDocuments()

  if (!recoveryTimer && accepting) {
    recoveryTimer = setInterval(() => {
      void scanForStuckDocuments()
    }, RECOVERY_INTERVAL_MS)
    recoveryTimer.unref?.()
  }
}

async function scanForStuckDocuments(): Promise<void> {
  if (!accepting) return

  try {
    const stuck = await prisma.document.findMany({
      where: {
        status: "PROCESSING",
        deletedAt: null,
        updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) },
      },
      select: { id: true },
      orderBy: { updatedAt: "asc" },
    })

    const fresh = stuck.filter(
      ({ id }) => !running.has(id) && !queued.has(id)
    )

    if (fresh.length) {
      console.log(
        `[pipeline] re-queuing ${fresh.length} document(s) left in PROCESSING`
      )
    }

    for (const { id } of fresh) enqueue(id, { kind: "recover" })
  } catch (err) {
    console.error(
      "[pipeline] could not recover stuck documents:",
      (err as Error).message
    )
  }
}

/**
 * Stop accepting new jobs (graceful shutdown). Queued-but-not-started
 * documents stay PROCESSING and are recovered by the next process once
 * stale. Running jobs continue; use drainPipeline() to wait for them.
 */
export function stopPipeline(): void {
  accepting = false

  queue.length = 0
  queued.clear()
  claims.clear()
  rerunRequested.clear()

  if (recoveryTimer) {
    clearInterval(recoveryTimer)
    recoveryTimer = null
  }
}

/**
 * Stop accepting jobs and wait for running ones to finish, at most
 * `timeoutMs`. Resolves true when everything finished, false on timeout.
 * Never rejects.
 */
export async function drainPipeline(timeoutMs = 30_000): Promise<boolean> {
  stopPipeline()

  if (activeJobs.size === 0) return true

  let timer: ReturnType<typeof setTimeout> | undefined

  const finished = await Promise.race([
    Promise.allSettled([...activeJobs]).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
    }),
  ])

  if (timer) clearTimeout(timer)

  if (!finished) {
    console.warn(
      `[pipeline] ${activeJobs.size} job(s) still running after ${timeoutMs}ms; they will be recovered later`
    )
  }

  return finished
}

/**
 * Mark a document FAILED. Never throws. Existing chunks are kept, so a
 * previously indexed document stays searchable (see searchable filters).
 */
async function markFailed(documentId: string): Promise<void> {
  await prisma.document
    .updateMany({
      where: { id: documentId, deletedAt: null },
      data: { status: "FAILED" },
    })
    .catch(() => {})
}

/**
 * Replace all chunks of a document atomically and write its final status
 * in the same transaction: old chunks are removed and new ones inserted
 * together, so search never sees a half-indexed document.
 *
 * The document row is locked first (FOR UPDATE) and skipped when it is
 * soft-deleted, so a job that runs while the document is deleted can't
 * re-insert chunks (the delete waits for us, or we see its deletedAt).
 * Returns false when the document was deleted (nothing written).
 */
async function replaceChunks(
  documentId: string,
  rows: { chunkIndex: number; content: string; embedding: number[] }[],
  data: Prisma.DocumentUpdateManyMutationInput
): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      const live = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Document"
        WHERE id = ${documentId} AND "deletedAt" IS NULL
        FOR UPDATE
      `

      if (live.length === 0) return false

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

      await tx.document.updateMany({
        where: { id: documentId, deletedAt: null },
        data,
      })

      return true
    },
    { timeout: 120_000, maxWait: 30_000 }
  )
}

/**
 * Update a document unless it was deleted meanwhile. Returns false when
 * it is deleted (or gone).
 */
async function updateIfLive(
  documentId: string,
  data: Prisma.DocumentUpdateManyMutationInput
): Promise<boolean> {
  const { count } = await prisma.document.updateMany({
    where: { id: documentId, deletedAt: null },
    data,
  })
  return count === 1
}

/** Result of embedding every chunk of a document. */
export interface EmbedAllResult {
  /** One entry per input; null when that chunk could not be embedded. */
  embeddings: (number[] | null)[]
  failed: number
  lastError?: string
}

/**
 * Embed `inputs` in batches of `batchSize`, with at most `concurrency`
 * batches in flight. A failed batch (error or missing vectors) is retried
 * up to `attempts` times in total. Batch content and order are unchanged.
 * Throws only when `signal` is aborted.
 */
export async function embedAllInBatches(
  inputs: string[],
  embed: (texts: string[]) => Promise<number[][]>,
  options: {
    batchSize?: number
    concurrency?: number
    attempts?: number
    retryDelayMs?: number
    signal?: AbortSignal
    onBatch?: (start: number, size: number, total: number) => void
  } = {}
): Promise<EmbedAllResult> {
  const batchSize = Math.max(1, options.batchSize ?? EMBEDDING_BATCH_SIZE)
  const concurrency = Math.max(1, options.concurrency ?? EMBEDDING_CONCURRENCY)
  const attempts = Math.max(1, options.attempts ?? EMBEDDING_BATCH_ATTEMPTS)
  const retryDelayMs = options.retryDelayMs ?? 2000

  const embeddings: (number[] | null)[] = inputs.map(() => null)
  const starts: number[] = []
  for (let start = 0; start < inputs.length; start += batchSize) starts.push(start)

  let failed = 0
  let lastError: string | undefined
  let next = 0

  const runBatch = async (start: number) => {
    const batch = inputs.slice(start, start + batchSize)
    options.onBatch?.(start, batch.length, inputs.length)

    for (let attempt = 1; attempt <= attempts; attempt++) {
      options.signal?.throwIfAborted()

      try {
        const vectors = await embed(batch)

        const complete =
          Array.isArray(vectors) &&
          vectors.length === batch.length &&
          vectors.every((v) => Array.isArray(v) && v.length > 0)

        if (!complete) {
          throw new Error("embedding response was missing vectors")
        }

        vectors.forEach((vector, j) => {
          embeddings[start + j] = vector
        })
        return
      } catch (err) {
        options.signal?.throwIfAborted()

        // AIProviderError is sanitised (no headers / API keys).
        lastError = (err as Error)?.message ?? String(err)

        console.error(
          `[pipeline] embedding batch ${start + 1}-${start + batch.length} failed (attempt ${attempt}/${attempts}):`,
          lastError
        )

        if (attempt < attempts && retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
        }
      }
    }

    failed += batch.length
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, starts.length) }, async () => {
      while (next < starts.length) {
        await runBatch(starts[next++])
      }
    })
  )

  return { embeddings, failed, lastError }
}

/**
 * Key-field columns to write. When extraction failed (transient error),
 * existing values are left untouched — only fieldsExtractedAt is cleared
 * so the backfill retries it.
 */
function keyFieldColumns(
  keyFields: Parameters<typeof fieldsToColumns>[0],
  fieldsOk: boolean
) {
  return fieldsOk
    ? fieldsToColumns(keyFields, true)
    : { fieldsExtractedAt: null }
}

/**
 * Full document AI processing pipeline:
 *
 * Storage download → text extraction → summary → chunking →
 * embeddings → atomic chunk replacement → READY
 *
 * Runs in the background via enqueueDocumentProcessing(), within
 * PIPELINE_JOB_TIMEOUT_MS. Never throws: every failure (including the
 * time limit) marks the document FAILED; existing chunks are kept.
 */
export async function processDocument(
  documentId: string
): Promise<void> {
  const controller = new AbortController()

  const timer = setTimeout(() => {
    controller.abort(
      new TimeoutError(
        `Processing exceeded the time limit of ${Math.round(PIPELINE_JOB_TIMEOUT_MS / 1000)}s`
      )
    )
  }, PIPELINE_JOB_TIMEOUT_MS)
  timer.unref?.()

  // Rejects when the job is aborted, so a hung step can't hold the slot.
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true }
    )
  })
  aborted.catch(() => {})

  try {
    await Promise.race([
      runPipeline(documentId, controller.signal),
      aborted,
    ])
  } catch (err) {
    // Stop a still-running (timed out) run at its next checkpoint.
    if (!controller.signal.aborted) controller.abort(err)

    console.error(
      `[pipeline] failed for ${documentId}:`,
      (err as Error)?.message ?? err
    )

    await markFailed(documentId)
  } finally {
    clearTimeout(timer)
  }
}

async function runPipeline(
  documentId: string,
  signal: AbortSignal
): Promise<void> {
  /** Stop before any write once the job was timed out / cancelled. */
  const checkpoint = () => signal.throwIfAborted()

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

    checkpoint()
    await updateIfLive(documentId, { status: "READY" })

    return
  }

  // Status is already PROCESSING (set atomically by claimDocument).
  console.log(
    `[pipeline] starting ${documentId}: "${doc.title}"`
  )

  /* STEP 1 — download original file */
  const buffer =
    await storage.download(
      doc.storagePath
    )

  checkpoint()

  console.log(
    `[pipeline] downloaded ${documentId}: ${buffer.length} bytes`
  )

  /*
   * STEP 2 — complete text extraction (PDF, scanned PDF, image, DOCX, XLSX).
   * A real extraction failure throws (→ FAILED, old chunks kept); "" means
   * the file genuinely has no text.
   */
  const text = sanitizeText(
    await extractText(
      buffer,
      doc.fileType as FileType,
      doc.mimeType,
      { signal }
    )
  )

  checkpoint()

  console.log(
    `[pipeline] extracted ${documentId}: ${text.length} characters`
  )

  /* STEP 3 — empty document: nothing to embed */
  if (!text) {
    const written = await replaceChunks(documentId, [], {
      status: "READY",
      extractedText: "",
      summary: null,
      ...fieldsToColumns(null),
    })

    if (!written) {
      console.log(`[pipeline] ${documentId}: deleted during processing; skipped`)
      return
    }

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
      // End on a complete sentence rather than mid-word.
      summary = clipToSentence(generated, SUMMARY_MAX_CHARS_STORED)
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

  checkpoint()

  /* STEP 4b — structured key fields (optional; failure is non-fatal) */
  const { fields: keyFields, ok: fieldsOk } = await tryExtractKeyFields(
    text,
    doc.title,
    doc.fileName
  )

  checkpoint()

  if (!summary && keyFields?.summary) {
    summary = keyFields.summary
  }

  console.log(
    `[pipeline] ${documentId}: key fields ${keyFields ? `found (${keyFields.docKind ?? "?"})` : fieldsOk ? "not found" : "extraction failed (existing fields kept)"}`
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
   * atomic replacement below. Batches run 2 at a time and a failed batch
   * is retried.
   */
  const { embeddings, failed, lastError } = await embedAllInBatches(
    chunks.map((content) => `${contextPrefix}\n${content}`),
    (texts) => ai.embed(texts),
    {
      signal,
      onBatch: (start, size, total) =>
        console.log(
          `[pipeline] ${documentId}: embedding chunks ${start + 1}-${start + size}/${total}`
        ),
    }
  )

  checkpoint()

  /*
   * Any chunk that could not be embedded → don't replace a complete index
   * with a partial one. Mark FAILED so it can be reprocessed; chunks from
   * a previous successful run stay in place (and searchable).
   */
  if (failed > 0) {
    await updateIfLive(documentId, {
      status: "FAILED",
      extractedText: text,
      summary,
      ...keyFieldColumns(keyFields, fieldsOk),
    })

    console.error(
      `[pipeline] ${documentId}: ${failed} of ${chunks.length} chunks failed to embed after ${EMBEDDING_BATCH_ATTEMPTS} attempts` +
        ` (last error: ${lastError ?? "unknown"}); existing chunks kept, marked FAILED`
    )

    return
  }

  const rows = chunks.map((content, index) => ({
    chunkIndex: index,
    content,
    embedding: embeddings[index]!,
  }))

  /*
   * STEP 7+8 — atomically replace chunks, store the complete text and mark
   * READY (one transaction; skipped if the document was deleted meanwhile).
   */
  const written = await replaceChunks(documentId, rows, {
    status: "READY",
    extractedText: text,
    summary,
    ...keyFieldColumns(keyFields, fieldsOk),
  })

  if (!written) {
    console.log(`[pipeline] ${documentId}: deleted during processing; skipped`)
    return
  }

  await createReadyNotification(
    doc.uploadedById,
    doc.title
  )

  console.log(
    `[pipeline] processed ${documentId}: ${rows.length} chunks embedded, ${text.length} characters stored`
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