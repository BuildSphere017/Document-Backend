import { prisma } from "../../config/prisma.js"
import type { Role } from "@prisma/client"
import { retrieve, retrieveWithinDocs, chunksForDocs, resolveAllowed } from "./retrieval.js"
import { specificWords } from "./intent.js"
import { logSnippet, searchableDocumentSql } from "./shared.js"
import type { AllowedCategories, ChunkHit, DocumentCandidate } from "./shared.js"

/**
 * Hybrid retrieval: vector search + Postgres full-text + fuzzy (trigram)
 * title match + the existing keyword match, merged with Reciprocal Rank
 * Fusion. Full-text and trigram need prisma/sql/04_hybrid_search.sql; when
 * it hasn't been applied they are skipped and the rest still works.
 */

/** Standard RRF constant: dampens the weight of top ranks. */
export const RRF_K = 60

/** Candidate chunks fetched from each retriever before fusion. */
const PER_LIST_LIMIT = 30

/** Minimum word_similarity for a fuzzy title / file-name match. */
const TRIGRAM_THRESHOLD = 0.55

export interface RankedList {
  name: string
  hits: ChunkHit[]
}

export interface FusedHit extends ChunkHit {
  fusedScore: number
  /** Which retrievers found this chunk, e.g. ["semantic", "fulltext"]. */
  sources: string[]
}

/**
 * Reciprocal Rank Fusion: score = Σ 1 / (k + rank) over every list a chunk
 * appears in (rank starts at 1). Chunks are keyed by chunkId; the first
 * occurrence supplies the row data, and the smallest distance is kept.
 */
export function rrfFuse(lists: RankedList[], k = RRF_K): FusedHit[] {
  const fused = new Map<string, FusedHit>()

  for (const list of lists) {
    const seenInList = new Set<string>()

    list.hits.forEach((hit, index) => {
      // A chunk counts once per list (its best rank).
      if (seenInList.has(hit.chunkId)) return
      seenInList.add(hit.chunkId)

      const contribution = 1 / (k + index + 1)
      const existing = fused.get(hit.chunkId)

      if (existing) {
        existing.fusedScore += contribution
        existing.sources.push(list.name)
        existing.distance = Math.min(existing.distance, Number(hit.distance))
      } else {
        fused.set(hit.chunkId, {
          ...hit,
          distance: Number(hit.distance),
          fusedScore: contribution,
          sources: [list.name],
        })
      }
    })
  }

  return [...fused.values()].sort((a, b) => b.fusedScore - a.fusedScore)
}

/* ------------------------------------------------------------------ */
/* Feature detection (has 04_hybrid_search.sql been applied?)          */
/* ------------------------------------------------------------------ */

export interface HybridSupport {
  fullText: boolean
  trigram: boolean
  /** Structured key-field columns (Document.partyName etc.) exist. */
  fields: boolean
}

/** Interpret the detection query row. */
export function supportFromRow(
  row: { fts?: unknown; trgm?: unknown; fields?: unknown } | undefined
): HybridSupport {
  return {
    fullText: row?.fts === true,
    trigram: row?.trgm === true,
    fields: row?.fields === true,
  }
}

const SUPPORT_TTL_MS = 10 * 60 * 1000
let supportCache: { value: HybridSupport; at: number } | null = null
let warnedMissing = false

export function resetHybridSupportCache() {
  supportCache = null
}

/**
 * Check once (cached for 10 minutes) whether the full-text column and the
 * pg_trgm extension exist. Never throws.
 */
export async function getHybridSupport(): Promise<HybridSupport> {
  if (supportCache && Date.now() - supportCache.at < SUPPORT_TTL_MS) {
    return supportCache.value
  }

  let value: HybridSupport = { fullText: false, trigram: false, fields: false }

  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ fts: boolean; trgm: boolean; fields: boolean }>>(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'DocumentChunk' AND column_name = 'searchVector'
        ) AS fts,
        EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS trgm,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'Document' AND column_name = 'partyName'
        ) AS fields
    `)
    value = supportFromRow(rows[0])
  } catch (error: any) {
    console.warn("[ai:hybrid] feature check failed:", error?.message ?? String(error))
  }

  if ((!value.fullText || !value.trigram) && !warnedMissing) {
    warnedMissing = true
    console.warn(
      `[ai:hybrid] full-text=${value.fullText} trigram=${value.trigram}. ` +
        "Run prisma/sql/04_hybrid_search.sql to enable hybrid search; using vector + keyword search meanwhile."
    )
  }

  supportCache = { value, at: Date.now() }
  return value
}

/** SQL errors meaning "the hybrid objects are missing" → re-check later. */
function isMissingObjectError(error: any): boolean {
  const text = `${error?.code ?? ""} ${error?.meta?.code ?? ""} ${error?.message ?? ""}`
  return /42703|42883|42704|does not exist/i.test(text)
}

/* ------------------------------------------------------------------ */
/* Query helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * Question / filler words that carry no search meaning. Kept separate from
 * intent.ts STOPWORDS so the existing keyword scoring is unchanged.
 */
const QUERY_NOISE = new Set([
  "what", "whats", "is", "are", "was", "were", "be", "which", "who", "whom", "whose",
  "how", "why", "when", "where", "does", "do", "did", "can", "could", "would", "should",
  "will", "tell", "me", "please", "give", "show", "find", "about", "there", "any",
  // Hinglish
  "kya", "hai", "hain", "kitna", "kitni", "kitne", "ka", "ki", "ke", "ko", "se", "mein",
  "me", "batao", "bataiye", "dikhao", "kaun", "kab", "kaha", "kahan", "kaise",
])

/** specificWords minus question / filler words. */
function searchWords(query: string): string[] {
  return specificWords(query).filter((word) => !QUERY_NOISE.has(word))
}

/**
 * Build an OR'ed prefix tsquery string from the meaningful query words,
 * e.g. "bitupoxy drying time" → "bitupoxy:* | drying:* | time:*".
 * Only letters/digits survive, so the result is always valid to_tsquery
 * input. Returns null when nothing is left.
 */
export function buildTsQuery(query: string, maxTerms = 12, joiner: "|" | "&" = "|"): string | null {
  const terms = [
    ...new Set(
      searchWords(query)
        .map((word) => word.replace(/[^\p{L}\p{M}\p{N}]/gu, ""))
        .filter((word) => word.length >= 2)
    ),
  ].slice(0, maxTerms)

  if (!terms.length) return null

  return terms.map((term) => (term.length >= 4 ? `${term}:*` : term)).join(` ${joiner} `)
}

/** Words long enough to be worth fuzzy-matching against titles. */
export function fuzzyWords(query: string, maxWords = 8): string[] {
  return [...new Set(searchWords(query).filter((word) => word.length >= 4))].slice(0, maxWords)
}

/**
 * Words that describe the KIND of document ("PO", "approval", "bill") rather
 * than WHICH one. They are ignored when checking whether a title names what
 * the user asked for, so "L&T PO" is matched on "larsen toubro", not "po".
 */
const GENERIC_NAME_WORDS = new Set([
  "po", "purchase", "order", "orders", "bill", "bills", "invoice", "invoices",
  "approval", "approvals", "approved", "report", "reports", "test", "tests",
  "list", "lists", "make", "makes", "brochure", "brochures", "guide", "certificate",
  "certificates", "limited", "ltd", "pvt", "private", "company", "product", "products",
  "document", "documents", "doc", "docs", "file", "files", "copy", "letter", "work",
  "send", "bhejo", "chahiye", "need", "want", "latest", "new", "old", "for", "the",
  "and", "with", "from", "tds", "sheet", "data", "technical", "selection",
  // Properties asked ABOUT a product, not part of its name.
  "drying", "dry", "time", "pot", "life", "shelf", "coverage", "price", "rate", "cost",
  "density", "thickness", "application", "method", "curing", "cure", "temperature",
  "strength", "storage", "mixing", "ratio", "colour", "color", "packing", "pack", "size",
])

/** Query words that name a specific party / product / project. */
export function nameWords(query: string, maxWords = 6): string[] {
  return [
    ...new Set(
      searchWords(query)
        .map((word) => word.replace(/[^\p{L}\p{M}\p{N}]/gu, ""))
        .filter((word) => word.length >= 3 && !GENERIC_NAME_WORDS.has(word))
    ),
  ].slice(0, maxWords)
}

/** Minimum per-word similarity for a word to count as "in the title". */
const TITLE_WORD_THRESHOLD = 0.6

/**
 * Bonus added to every chunk of a document whose title / file name contains
 * the names in the query. RRF scores top out around 5 × 1/61 ≈ 0.08, so a
 * full-coverage bonus of 0.06 lifts the named document above documents that
 * merely mention "PO" or "approval" in many chunks.
 */
export const TITLE_MATCH_BOOST = 0.06

export interface TitleMatch {
  documentId: string
  /** Fraction of the query's name words found in the title (0–1). */
  coverage: number
}

/** Bonus for a title match: only meaningful coverage counts, full coverage counts most. */
export function titleBoost(coverage: number): number {
  if (coverage < 0.5) return 0
  return TITLE_MATCH_BOOST * coverage * coverage
}

/**
 * Add per-document title bonuses to fused hits and re-sort. Hits from a
 * boosted document are tagged with the "title" source.
 */
export function applyTitleBoost(hits: FusedHit[], matches: TitleMatch[]): FusedHit[] {
  const boosts = new Map<string, number>()
  for (const match of matches) {
    const boost = titleBoost(match.coverage)
    if (boost > 0) boosts.set(match.documentId, Math.max(boosts.get(match.documentId) ?? 0, boost))
  }
  if (!boosts.size) return hits

  return hits
    .map((hit) => {
      const boost = boosts.get(hit.documentId)
      if (!boost) return hit
      return { ...hit, fusedScore: hit.fusedScore + boost, sources: [...hit.sources, "title"] }
    })
    .sort((a, b) => b.fusedScore - a.fusedScore)
}

/** Shared permission / scope SQL. Appends params and returns the clause. */
function scopeClause(
  params: unknown[],
  allowed: string[] | null,
  documentIds?: string[]
): string {
  let sql = ""

  if (allowed !== null) {
    params.push(allowed.length ? allowed : ["__none__"])
    sql += ` AND d."categoryId" = ANY($${params.length}::text[])`
  }

  if (documentIds?.length) {
    params.push(documentIds)
    sql += ` AND d.id = ANY($${params.length}::text[])`
  }

  return sql
}

/** Full-text search over chunk content (title/file name boost the rank). */
async function fullTextSearch(
  query: string,
  allowed: string[] | null,
  limit: number,
  documentIds?: string[]
): Promise<ChunkHit[]> {
  const anyTerms = buildTsQuery(query, 12, "|")
  const allTerms = buildTsQuery(query, 12, "&")
  if (!anyTerms || !allTerms) return []

  const params: unknown[] = [anyTerms, limit, allTerms]
  const scope = scopeClause(params, allowed, documentIds)

  return prisma.$queryRawUnsafe<ChunkHit[]>(
    `
    SELECT
      c.id AS "chunkId",
      c."documentId",
      c.content,
      c.page,
      0.5 AS distance,
      d.title,
      d."fileName",
      d."fileType"::text AS "fileType",
      d."categoryId"
    FROM "DocumentChunk" c
    INNER JOIN "Document" d ON d.id = c."documentId",
      to_tsquery('simple', $1) q,
      to_tsquery('simple', $3) q_all
    WHERE
      c."searchVector" @@ q
      AND d."deletedAt" IS NULL
      -- no status filter: the chunk join already means "indexed", so
      -- documents being reprocessed keep their earlier chunks searchable
      ${scope}
    ORDER BY
      -- chunks containing every query term first, then term rank,
      -- then a boost when the title / file name matches
      (c."searchVector" @@ q_all)::int
        + ts_rank(c."searchVector", q)
        + 4 * ts_rank(
          to_tsvector('simple', regexp_replace(coalesce(d.title, '') || ' ' || coalesce(d."fileName", ''), '[_./-]+', ' ', 'g')),
          q
        )
      DESC
    LIMIT $2
    `,
    ...params
  )
}

/** Documents whose title / file name fuzzily contain a query word. */
async function trigramDocuments(
  query: string,
  allowed: string[] | null,
  limit: number,
  documentIds?: string[]
): Promise<string[]> {
  const words = fuzzyWords(query)
  if (!words.length) return []

  const params: unknown[] = [words, TRIGRAM_THRESHOLD, limit]
  const scope = scopeClause(params, allowed, documentIds)

  /*
   * `w <% lower(d.title)` is the indexable form of
   * word_similarity(w, lower(d.title)) >= threshold: it can use the GIN
   * trigram indexes on lower("title") / lower("fileName")
   * (04_hybrid_search.sql). The threshold is set to TRIGRAM_THRESHOLD for
   * this transaction only, so the prefilter keeps exactly the rows the
   * HAVING clause would keep.
   */
  const sql = `
    SELECT d.id, MAX(GREATEST(
      word_similarity(w, lower(d.title)),
      word_similarity(w, lower(d."fileName"))
    )) AS sim
    FROM "Document" d, unnest($1::text[]) AS w
    WHERE
      d."deletedAt" IS NULL
      AND ${searchableDocumentSql("d")}
      AND (w <% lower(d.title) OR w <% lower(d."fileName"))
      ${scope}
    GROUP BY d.id
    HAVING MAX(GREATEST(
      word_similarity(w, lower(d.title)),
      word_similarity(w, lower(d."fileName"))
    )) >= $2
    ORDER BY sim DESC
    LIMIT $3
    `

  const rows = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      `SELECT set_config('pg_trgm.word_similarity_threshold', $1, true)`,
      String(TRIGRAM_THRESHOLD)
    )
    return tx.$queryRawUnsafe<Array<{ id: string; sim: number }>>(sql, ...params)
  })

  return rows.map((row) => row.id)
}

/**
 * Documents whose title / file name contain the query's name words
 * (typo-tolerant), with the fraction of those words found.
 */
async function titleMatchDocuments(
  query: string,
  allowed: string[] | null,
  limit: number,
  documentIds?: string[]
): Promise<TitleMatch[]> {
  const words = nameWords(query)
  if (!words.length) return []

  const params: unknown[] = [words, TITLE_WORD_THRESHOLD, limit, words.length]
  const scope = scopeClause(params, allowed, documentIds)

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; matched: number; sim: number }>>(
    `
    SELECT d.id,
      SUM(CASE WHEN s.sim >= $2 THEN s.sim ELSE 0 END)::float AS matched,
      AVG(s.sim) AS sim
    FROM "Document" d
    CROSS JOIN LATERAL (
      SELECT w, word_similarity(
        w,
        regexp_replace(lower(d.title || ' ' || d."fileName"), '[_./&-]+', ' ', 'g')
      ) AS sim
      FROM unnest($1::text[]) AS w
    ) s
    WHERE
      d."deletedAt" IS NULL
      AND ${searchableDocumentSql("d")}
      ${scope}
    GROUP BY d.id
    HAVING SUM(CASE WHEN s.sim >= $2 THEN s.sim ELSE 0 END) * 2 >= $4
    ORDER BY matched DESC, sim DESC
    LIMIT $3
    `,
    ...params
  )

  return rows.map((row) => ({ documentId: row.id, coverage: row.matched / words.length }))
}

/** Best chunk per document, in the given document order. */
async function bestChunkPerDoc(
  query: string,
  userId: string,
  role: Role,
  documentIds: string[],
  allowed?: AllowedCategories
): Promise<ChunkHit[]> {
  if (!documentIds.length) return []

  const within = await retrieveWithinDocs(query, userId, role, documentIds, documentIds.length * 3, allowed)
  const best = new Map<string, ChunkHit>()
  for (const hit of within) {
    if (!best.has(hit.documentId)) best.set(hit.documentId, hit)
  }

  const missing = documentIds.filter((id) => !best.has(id))
  for (const hit of await chunksForDocs(missing, 1)) {
    if (!best.has(hit.documentId)) best.set(hit.documentId, hit)
  }

  return documentIds.map((id) => best.get(id)).filter((hit): hit is ChunkHit => Boolean(hit))
}

/**
 * Turn keyword-matched documents into a ranked chunk list: their best
 * chunk when one exists, otherwise a document-level stand-in (summary).
 */
export async function keywordDocsToHits(
  query: string,
  userId: string,
  role: Role,
  keywordDocs: DocumentCandidate[],
  maxDocs = 8,
  allowed?: AllowedCategories
): Promise<ChunkHit[]> {
  const top = keywordDocs.slice(0, maxDocs)
  if (!top.length) return []

  const within = await retrieveWithinDocs(
    query,
    userId,
    role,
    top.map((doc) => doc.id),
    top.length * 3,
    allowed
  )

  const best = new Map<string, ChunkHit>()
  for (const hit of within) {
    if (!best.has(hit.documentId)) best.set(hit.documentId, hit)
  }

  return top.map(
    (doc) =>
      best.get(doc.id) ?? {
        chunkId: `document-${doc.id}`,
        documentId: doc.id,
        content: doc.summary ?? doc.description ?? "",
        page: null,
        distance: 0.5,
        title: doc.title,
        fileName: doc.fileName,
        fileType: String(doc.fileType),
        categoryId: null,
      }
  )
}

/* ------------------------------------------------------------------ */
/* Structured document fields (prisma/sql/03_document_fields.sql)      */
/* ------------------------------------------------------------------ */

/**
 * Query words worth matching against party names, reference numbers and
 * product names: longer words, plus any token containing a digit
 * (PO / invoice numbers such as "4500123" or "669").
 */
export function fieldMatchTerms(query: string, maxTerms = 8): string[] {
  const words = searchWords(query)
  return [
    ...new Set(words.filter((word) => word.length >= 4 || (/\d/.test(word) && word.length >= 3))),
  ].slice(0, maxTerms)
}

/**
 * Documents whose extracted party name, reference number or product names
 * contain a query term; most distinct terms matched first.
 * TODO(fields): date / amount / docKind hints ("PO above 1 lakh in 2026")
 * could become filters here.
 */
async function fieldMatchDocuments(
  query: string,
  allowed: string[] | null,
  limit: number,
  documentIds?: string[]
): Promise<string[]> {
  const terms = fieldMatchTerms(query)
  if (!terms.length) return []

  const params: unknown[] = [terms, limit]
  const scope = scopeClause(params, allowed, documentIds)

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `
    SELECT d.id
    FROM "Document" d, unnest($1::text[]) AS w
    WHERE
      d."deletedAt" IS NULL
      AND ${searchableDocumentSql("d")}
      ${scope}
      AND (
        strpos(lower(coalesce(d."partyName", '')), w) > 0
        OR strpos(lower(coalesce(d."referenceNumber", '')), w) > 0
        OR strpos(lower(coalesce(d.fields->>'productNames', '')), w) > 0
      )
    GROUP BY d.id
    ORDER BY COUNT(DISTINCT w) DESC, MAX(d."updatedAt") DESC
    LIMIT $2
    `,
    ...params
  )

  return rows.map((row) => row.id)
}

export interface KeyDetailsRow {
  docKind?: string | null
  partyName?: string | null
  referenceNumber?: string | null
  documentDate?: string | null
  amount?: number | string | null
  currency?: string | null
  productNames?: unknown
}

/** One line of key details for the prompt, or "" when nothing is known. */
export function formatKeyDetails(row: KeyDetailsRow | undefined): string {
  if (!row) return ""

  const parts: string[] = []
  if (row.docKind) parts.push(`Type: ${row.docKind}`)
  if (row.partyName) parts.push(`Party: ${row.partyName}`)
  if (row.referenceNumber) parts.push(`Ref: ${row.referenceNumber}`)
  if (row.documentDate) parts.push(`Date: ${String(row.documentDate).slice(0, 10)}`)

  const amount = row.amount === null || row.amount === undefined ? NaN : Number(row.amount)
  if (Number.isFinite(amount)) {
    parts.push(`Amount: ${row.currency ? `${row.currency} ` : ""}${amount.toLocaleString("en-IN")}`)
  }

  const products = Array.isArray(row.productNames)
    ? row.productNames.filter((name): name is string => typeof name === "string" && name.trim() !== "")
    : []
  if (products.length) parts.push(`Products: ${products.slice(0, 8).join(", ")}`)

  return parts.join("; ")
}

/**
 * Key details per document id, for the answer prompt. Empty when the
 * columns don't exist yet or nothing was extracted. Never throws.
 */
export async function keyDetailsFor(documentIds: string[]): Promise<Map<string, string>> {
  const details = new Map<string, string>()
  if (!documentIds.length) return details

  const support = await getHybridSupport()
  if (!support.fields) return details

  try {
    const rows = await prisma.$queryRawUnsafe<Array<KeyDetailsRow & { id: string }>>(
      `
      SELECT
        d.id,
        d."docKind",
        d."partyName",
        d."referenceNumber",
        d."documentDate"::text AS "documentDate",
        d.amount,
        d.currency,
        d.fields->'productNames' AS "productNames"
      FROM "Document" d
      WHERE d.id = ANY($1::text[])
      `,
      documentIds
    )

    for (const row of rows) {
      const line = formatKeyDetails(row)
      if (line) details.set(row.id, line)
    }
  } catch (error: any) {
    if (isMissingObjectError(error)) resetHybridSupportCache()
    console.warn("[ai:fields] key details skipped:", error?.message?.split("\n").pop() ?? String(error))
  }

  return details
}

/* ------------------------------------------------------------------ */
/* Main entry                                                          */
/* ------------------------------------------------------------------ */

export interface HybridResult {
  /** Fused chunks, best first. */
  hits: FusedHit[]
  /** Raw vector hits (used for result confidence). */
  semanticHits: ChunkHit[]
}

/**
 * Run every available retriever in parallel and fuse them.
 * `keywordHits` comes from the existing keyword match (always available).
 */
export async function hybridRetrieve(
  query: string,
  userId: string,
  role: Role,
  options: {
    /**
     * Keyword-match hits. May be a promise, so keyword matching runs in
     * parallel with the other retrievers; it is only needed for fusion.
     */
    keywordHits?: ChunkHit[] | Promise<ChunkHit[]>
    documentIds?: string[]
    limit?: number
    /** Visible category ids, when the caller already looked them up. */
    allowed?: AllowedCategories
  } = {}
): Promise<HybridResult> {
  const { documentIds, limit = 30 } = options

  // Attach a handler now: if it rejects before we await it below, that
  // must not count as an unhandled rejection.
  const keywordHitsPromise = Promise.resolve(options.keywordHits ?? [])
  keywordHitsPromise.catch(() => {})

  const [support, allowed] = await Promise.all([
    getHybridSupport(),
    resolveAllowed(options.allowed, userId, role),
  ])

  const guard = async <T>(name: string, fn: () => Promise<T>, empty: T): Promise<T> => {
    try {
      return await fn()
    } catch (error: any) {
      if (isMissingObjectError(error)) resetHybridSupportCache()
      console.warn(`[ai:hybrid] ${name} failed:`, error?.message?.split("\n").pop() ?? String(error))
      return empty
    }
  }

  const [semanticHits, fullTextHits, trigramIds, fieldIds, titleMatches] = await Promise.all([
    guard(
      "semantic",
      () =>
        documentIds?.length
          ? retrieveWithinDocs(query, userId, role, documentIds, PER_LIST_LIMIT, allowed)
          : retrieve(query, userId, role, PER_LIST_LIMIT, allowed),
      [] as ChunkHit[]
    ),
    support.fullText
      ? guard("full-text", () => fullTextSearch(query, allowed, PER_LIST_LIMIT, documentIds), [] as ChunkHit[])
      : Promise.resolve([] as ChunkHit[]),
    support.trigram
      ? guard("trigram", () => trigramDocuments(query, allowed, 10, documentIds), [] as string[])
      : Promise.resolve([] as string[]),
    support.fields
      ? guard("fields", () => fieldMatchDocuments(query, allowed, 10, documentIds), [] as string[])
      : Promise.resolve([] as string[]),
    support.trigram
      ? guard("title", () => titleMatchDocuments(query, allowed, 10, documentIds), [] as TitleMatch[])
      : Promise.resolve([] as TitleMatch[]),
  ])

  // Title-matched documents need at least one chunk in the pool to be boosted.
  const titleIds = titleMatches
    .filter((match) => titleBoost(match.coverage) > 0)
    .map((match) => match.documentId)

  const [trigramHits, fieldHits, titleHits] = await Promise.all([
    guard("trigram chunks", () => bestChunkPerDoc(query, userId, role, trigramIds, allowed), [] as ChunkHit[]),
    guard("field chunks", () => bestChunkPerDoc(query, userId, role, fieldIds, allowed), [] as ChunkHit[]),
    guard("title chunks", () => bestChunkPerDoc(query, userId, role, titleIds, allowed), [] as ChunkHit[]),
  ])

  const keywordHits = await keywordHitsPromise

  const hits = applyTitleBoost(
    rrfFuse([
      { name: "semantic", hits: semanticHits },
      { name: "keyword", hits: keywordHits },
      { name: "fulltext", hits: fullTextHits },
      { name: "fuzzy", hits: trigramHits },
      { name: "fields", hits: fieldHits },
      { name: "named", hits: titleHits },
    ]),
    titleMatches
  ).slice(0, limit)

  console.log(
    `[ai:hybrid] "${logSnippet(query)}" semantic=${semanticHits.length} keyword=${keywordHits.length} ` +
      `fulltext=${fullTextHits.length} fuzzy=${trigramHits.length} fields=${fieldHits.length} =>`,
    hits
      .slice(0, 5)
      .map((hit) => `${hit.title} [${hit.sources.join("+")}]`)
      .join(", ")
  )

  return { hits, semanticHits }
}
