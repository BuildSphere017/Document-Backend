/** Max candidate documents loaded for keyword scoring. */
export const KEYWORD_CANDIDATE_LIMIT = 300

/**
 * SQL condition: is document `alias` searchable by AI?
 *
 * READY documents always are. A document being reprocessed (PROCESSING) or
 * whose re-run failed (FAILED) stays searchable while it still has chunks
 * from an earlier successful run; a brand-new upload (PROCESSING, no chunks
 * yet) is excluded. Callers still filter `deletedAt IS NULL`.
 *
 * Queries that INNER JOIN "DocumentChunk" already imply "has chunks", so
 * they need no status filter at all.
 */
export function searchableDocumentSql(alias = "d"): string {
  return `(${alias}.status = 'READY' OR EXISTS (SELECT 1 FROM "DocumentChunk" sc WHERE sc."documentId" = ${alias}.id))`
}

/** Prisma equivalent of searchableDocumentSql (combine with deletedAt: null). */
export const SEARCHABLE_DOCUMENT_WHERE = {
  OR: [{ status: "READY" as const }, { chunks: { some: {} } }],
}

/**
 * Visible category ids, looked up once per request and passed down:
 * null = everything visible, `undefined` = not looked up yet (the callee
 * looks it up itself).
 */
export type AllowedCategories = string[] | null | undefined

/** Shorten user text for logs (avoid storing full questions in logs). */
export function logSnippet(text: string, max = 60): string {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

export interface ChunkHit {
  chunkId: string
  documentId: string
  content: string
  page: number | null
  distance: number
  title: string
  fileName: string
  fileType: string
  categoryId: string | null
}

export interface DocumentCandidate {
  id: string
  title: string
  fileName: string
  keyword: string | null
  fileType: string
  description: string | null
  summary: string | null
  extractedText: string | null
  score: number
  matchedTerms: string[]
  phraseMatches: string[]
}

export interface AIResult {
  documentId: string
  title: string
  fileName: string
  fileType: string
  matchedParagraph: string
  /** Strength relative to the best result (1 = best). */
  confidence: number
  /** best | strong | related */
  relevance?: "best" | "strong" | "related"
  /** Why it matched: name, details, text, meaning (strongest first). */
  reasons?: string[]
  matchType: string
}

export const MAX_DISTANCE = 0.55

/**
 * Convert embedding array into pgvector format.
 */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`
}
