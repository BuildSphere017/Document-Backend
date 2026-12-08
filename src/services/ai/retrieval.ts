import { prisma } from "../../config/prisma.js"
import type { Role } from "@prisma/client"
import { visibleCategoryIds } from "../access.js"
import { logSnippet, MAX_DISTANCE, toVectorLiteral } from "./shared.js"
import type { ChunkHit } from "./shared.js"
import { embedCached } from "./embedCache.js"

/**
 * Semantic vector search.
 */
export async function retrieve(
  query: string,
  userId: string,
  role: Role,
  limit = 16
): Promise<ChunkHit[]> {
  const embedding = await embedCached(query)

  if (!embedding || embedding.length === 0) {
    return []
  }

  const vector = toVectorLiteral(embedding)

  const allowed = await visibleCategoryIds(
    userId,
    role
  )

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

  const rows =
    await prisma.$queryRawUnsafe<ChunkHit[]>(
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
        AND d.status = 'READY'
        AND c.embedding IS NOT NULL
        AND (c.embedding <=> $1::vector) < $3
        ${permissionCondition}
      ORDER BY
        c.embedding <=> $1::vector
      LIMIT $2
      `,
      ...params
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
        AND d.status = 'READY'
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
  limit = 16
): Promise<ChunkHit[]> {
  if (documentIds.length === 0) {
    return []
  }

  const embedding = await embedCached(query)

  if (!embedding || embedding.length === 0) {
    return []
  }

  const vector = toVectorLiteral(embedding)

  const allowed = await visibleCategoryIds(
    userId,
    role
  )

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

  const rows =
    await prisma.$queryRawUnsafe<ChunkHit[]>(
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
        AND d.status = 'READY'
        AND c.embedding IS NOT NULL
        AND (c.embedding <=> $1::vector) < $3
        ${permissionCondition}
      ORDER BY
        c.embedding <=> $1::vector
      LIMIT $2
      `,
      ...params
    )

  return rows
}
