import { MAX_DISTANCE } from "./shared.js"
import type { ChunkHit, DocumentCandidate, AIResult } from "./shared.js"
import { normalizeText } from "./intent.js"

/**
 * Check whether a lexical result is strong
 * enough to be treated as an actual match.
 */
export function isStrongDocumentMatch(
  candidate: DocumentCandidate
): boolean {
  const title = normalizeText(candidate.title)
  const fileName = normalizeText(candidate.fileName)
  const keyword = normalizeText(candidate.keyword)
  const summary = normalizeText(candidate.summary)

  if (
    candidate.phraseMatches.some(
      (phrase) =>
        title.includes(phrase) ||
        fileName.includes(phrase) ||
        keyword.includes(phrase)
    )
  ) {
    return true
  }

  if (
    candidate.matchedTerms.length >= 2 &&
    candidate.score >= 120
  ) {
    return true
  }

  const identityText = `${title} ${fileName} ${keyword} ${summary}`
  const identityHits = candidate.matchedTerms.filter((term) =>
    identityText.includes(term)
  ).length

  return (
    candidate.matchedTerms.length >= 2 &&
    identityHits >= 2 &&
    candidate.score >= 90
  )
}

/**
 * Remove duplicate chunks.
 */
export function dedupeChunks(
  hits: ChunkHit[]
): ChunkHit[] {
  const seen =
    new Set<string>()

  return hits.filter(
    (hit) => {
      if (
        seen.has(hit.chunkId)
      ) {
        return false
      }

      seen.add(hit.chunkId)

      return true
    }
  )
}

/**
 * Remove duplicate documents.
 */
export function dedupeByDoc(
  hits: ChunkHit[]
): ChunkHit[] {
  const seen =
    new Set<string>()

  return hits.filter(
    (hit) => {
      if (
        seen.has(
          hit.documentId
        )
      ) {
        return false
      }

      seen.add(
        hit.documentId
      )

      return true
    }
  )
}

/**
 * Convert document hits into the exact
 * result format expected by the frontend.
 *
 * IMPORTANT:
 * We return documentId rather than storagePath.
 *
 * The frontend/backend document APIs are
 * responsible for generating secure preview
 * and download URLs.
 */
export function makeAIResults(
  hits: ChunkHit[],
  semanticHits: ChunkHit[],
  keywordDocs: DocumentCandidate[],
  limit = 10
): AIResult[] {
  const uniqueHits =
    dedupeByDoc(hits).slice(
      0,
      limit
    )

  return uniqueHits.map(
    (hit) => {
      const semantic =
        semanticHits.find(
          (item) =>
            item.documentId ===
            hit.documentId
        )

      const confidence =
        semantic
          ? Math.max(
              0,
              Math.min(
                1,
                1 -
                  semantic.distance /
                    MAX_DISTANCE
              )
            )
          : 0.75

      const lexical =
        keywordDocs.some(
          (document) =>
            document.id ===
            hit.documentId
        )

      return {
        documentId:
          hit.documentId,
        title:
          hit.title,
        fileName:
          hit.fileName,
        fileType:
          hit.fileType,
        matchedParagraph:
          hit.content?.slice(
            0,
            500
          ) ?? "",
        confidence,
        matchType:
          lexical
            ? "keyword"
            : "semantic",
      }
    }
  )
}
