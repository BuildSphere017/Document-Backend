import { prisma } from "../../config/prisma.js"
import type { Role } from "@prisma/client"
import { visibleCategoryIds } from "../access.js"
import { logSnippet, MAX_DISTANCE, toVectorLiteral } from "./shared.js"
import type { AllowedCategories, ChunkHit } from "./shared.js"
import { embedCached } from "./embedCache.js"

/**
 * Visible category ids for the user, unless the caller already looked
 * them up for this request.
 */
export async function resolveAllowed(
  allowed: AllowedCategories,
  userId: string,
  role: Role
): Promise<string[] | null> {
  return allowed === undefined ? visibleCategoryIds(userId, role) : allowed
}

/**
 * HNSW candidate list size for vector queries (env AI_HNSW_EF_SEARCH,
 * default 200; 0 disables). pgvector's default of 40 returns too few rows
 * once permission / document filters are applied after the index scan.
 */
export function hnswEfSearch(): number {
  const raw = process.env.AI_HNSW_EF_SEARCH
  if (raw === undefined || raw.trim() === "") return 200

  const value = Math.floor(Number(raw))
  if (!Number.isFinite(value) || value <= 0) return 0

  // pgvector accepts 1..1000.
  return Math.min(1000, value)
}

let efSearchUnsupported = false

/**
 * Run a vector-search query with `SET LOCAL hnsw.ef_search` in its own
 * transaction. If the setting is rejected (older pgvector / no extension),
 * it is skipped from then on and the query runs plainly.
 */
async function vectorQuery<T>(sql: string, params: unknown[]): Promise<T[]> {
  const ef = hnswEfSearch()

  if (!ef || efSearchUnsupported) {
    return prisma.$queryRawUnsafe<T[]>(sql, ...params)
  }

  let settingApplied = false

  try {
    return await prisma.$transaction(async (tx) => {
      // ef is a validated integer: safe to inline (SET can't take parameters).
      await tx.$executeRawUnsafe(`SET LOCAL hnsw.ef_search = ${ef}`)
      settingApplied = true
      return tx.$queryRawUnsafe<T[]>(sql, ...params)
    })
  } catch (error: any) {
    if (settingApplied) throw error

    const message = String(error?.message ?? error)

    // Remember only a real "unknown setting" error, not e.g. a pool timeout.
    if (/ef_search|hnsw|parameter/i.test(message)) efSearchUnsupported = true

    console.warn(
      "[ai:retrieve] hnsw.ef_search not applied; using defaults:",
      message.split("\n").pop()
    )
    return prisma.$queryRawUnsafe<T[]>(sql, ...params)
  }
}

/**
 * Semantic vector search.
 */
export async function retrieve(
  query: string,
  userId: string,
  role: Role,
  limit = 16,
  allowedCategories?: AllowedCategories
): Promise<ChunkHit[]> {
  const [embedding, allowed] = await Promise.all([
    embedCached(query),
    resolveAllowed(allowedCategories, userId, role),
  ])

  if (!embedding || embedding.length === 0) {
    return []
  }

  const vector = toVectorLiteral(embedding)

  const permissionCondition =
    allowed === null
      ? ""
      : `AND d."categoryId" = ANY($4::text[])`

  const params: any[] = [
    vector,
    limit,
    MAX_DISTANCE,
  ]

  if (allowed !== null) {
    params.push(
      allowed.length
        ? allowed
        : ["__none__"]
    )
  }

  // No status filter: the chunk join already means "has chunks", so READY
  // documents and documents being reprocessed (or whose re-run failed)
  // keep their earlier chunks searchable.
  const rows =
    await vectorQuery<ChunkHit>(
      `
      SELECT
        c.id AS "chunkId",
        c."documentId",
        c.content,
        c.page,
        (c.embedding <=> $1::vector) AS distance,
        d.title,
        d."fileName",
        d."fileType"::text AS "fileType",
        d."categoryId"
      FROM "DocumentChunk" c
      INNER JOIN "Document" d
        ON d.id = c."documentId"
      WHERE
        d."deletedAt" IS NULL
        AND c.embedding IS NOT NULL
        AND (c.embedding <=> $1::vector) < $3
        ${permissionCondition}
      ORDER BY
        c.embedding <=> $1::vector
      LIMIT $2
      `,
      params
    )

  if (rows.length) {
    console.log(
      `[ai:retrieve] "${logSnippet(query)}" =>`,
      rows
        .slice(0, 6)
        .map(
          (row) =>
            `${row.title} (${Number(
              row.distance
            ).toFixed(3)})`
        )
        .join(", ")
    )
  } else {
    console.log(
      `[ai:retrieve] "${logSnippet(query)}" => no semantic matches`
    )
  }

  return rows
}


/**
 * Retrieve multiple chunks per document.
 *
 * Used as a fallback when semantic retrieval
 * cannot find a chunk for a document.
 */
export async function chunksForDocs(
  ids: string[],
  limitPerDoc = 5
): Promise<ChunkHit[]> {
  if (!ids.length) {
    return []
  }

  // No status filter: joined chunks imply the document has been indexed.
  const rows =
    await prisma.$queryRawUnsafe<ChunkHit[]>(
      `
      SELECT
        c.id AS "chunkId",
        c."documentId",
        c.content,
        c.page,
        0 AS distance,
        d.title,
        d."fileName",
        d."fileType"::text AS "fileType",
        d."categoryId",
        c."chunkIndex"
      FROM "DocumentChunk" c
      INNER JOIN "Document" d
        ON d.id = c."documentId"
      WHERE
        c."documentId" = ANY($1::text[])
        AND d."deletedAt" IS NULL
      ORDER BY
        c."documentId",
        c."chunkIndex" ASC
      `,
      ids
    )

  const counts = new Map<string, number>()

  return rows.filter((row) => {
    const count =
      counts.get(row.documentId) ?? 0

    if (count >= limitPerDoc) {
      return false
    }

    counts.set(
      row.documentId,
      count + 1
    )

    return true
  })
}

/**
 * Semantic search restricted to specific
 * documents.
 *
 * Useful when lexical search has identified
 * the correct document but we still need the
 * most relevant section inside it.
 */
export async function retrieveWithinDocs(
  query: string,
  userId: string,
  role: Role,
  documentIds: string[],
  limit = 16,
  allowedCategories?: AllowedCategories
): Promise<ChunkHit[]> {
  if (documentIds.length === 0) {
    return []
  }

  const [embedding, allowed] = await Promise.all([
    embedCached(query),
    resolveAllowed(allowedCategories, userId, role),
  ])

  if (!embedding || embedding.length === 0) {
    return []
  }

  const vector = toVectorLiteral(embedding)

  const permissionCondition =
    allowed === null
      ? ""
      : `AND d."categoryId" = ANY($5::text[])`

  const params: any[] = [
    vector,
    limit,
    MAX_DISTANCE,
    documentIds,
  ]

  if (allowed !== null) {
    params.push(
      allowed.length
        ? allowed
        : ["__none__"]
    )
  }

  // No status filter: see retrieve().
  const rows =
    await vectorQuery<ChunkHit>(
      `
      SELECT
        c.id AS "chunkId",
        c."documentId",
        c.content,
        c.page,
        (c.embedding <=> $1::vector) AS distance,
        d.title,
        d."fileName",
        d."fileType"::text AS "fileType",
        d."categoryId"
      FROM "DocumentChunk" c
      INNER JOIN "Document" d
        ON d.id = c."documentId"
      WHERE
        c."documentId" = ANY($4::text[])
        AND d."deletedAt" IS NULL
        AND c.embedding IS NOT NULL
        AND (c.embedding <=> $1::vector) < $3
        ${permissionCondition}
      ORDER BY
        c.embedding <=> $1::vector
      LIMIT $2
      `,
      params
    )

  return rows
}
