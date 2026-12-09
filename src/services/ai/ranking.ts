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
  // A document counts once; its best-ranked chunk represents it.
  const uniqueHits = dedupeByDoc(hits).slice(0, limit)
  if (!uniqueHits.length) return []

  // Which retrievers found each DOCUMENT (any of its chunks).
  const docSources = new Map<string, Set<string>>()
  for (const hit of hits as Array<ChunkHit & { sources?: string[] }>) {
    const set = docSources.get(hit.documentId) ?? new Set<string>()
    for (const source of hit.sources ?? []) set.add(source)
    docSources.set(hit.documentId, set)
  }
  const semanticIds = new Set(semanticHits.map((hit) => hit.documentId))
  const keywordIds = new Set(keywordDocs.map((doc) => doc.id))

  const scores = uniqueHits.map((hit, index) =>
    fusedScoreOf(hit) ?? Math.max(0.2, 1 - index * 0.12)
  )
  const top = Math.max(...scores) || 1

  const results = uniqueHits.map((hit, index) => {
    const relative = Math.max(0, Math.min(1, scores[index] / top))
    const sources = docSources.get(hit.documentId) ?? new Set<string>()
    if (semanticIds.has(hit.documentId)) sources.add("semantic")
    if (keywordIds.has(hit.documentId)) sources.add("keyword")
    const reasons = matchReasons([...sources])

    return {
      documentId: hit.documentId,
      title: hit.title,
      fileName: hit.fileName,
      fileType: hit.fileType,
      matchedParagraph: hit.content?.slice(0, 500) ?? "",
      // Strength relative to the best result on this page (1 = best).
      confidence: relative,
      relevance: relevanceTier(relative),
      reasons,
      // Kept for older clients: the strongest reason.
      matchType: reasons[0] ?? "meaning",
    }
  })

  return dropWeakResults(results)
}

/** Fused (hybrid) score when the hit came from hybrid retrieval. */
function fusedScoreOf(hit: ChunkHit): number | undefined {
  const score = (hit as ChunkHit & { fusedScore?: number }).fusedScore
  return typeof score === "number" && Number.isFinite(score) && score > 0 ? score : undefined
}

/** How a result relates to the best one: shown as a label, not a fake percentage. */
export function relevanceTier(relative: number): "best" | "strong" | "related" {
  if (relative >= 0.8) return "best"
  if (relative >= 0.45) return "strong"
  return "related"
}

/** Retriever names → user-facing reasons, strongest first, no duplicates. */
const REASON_OF: Record<string, string> = {
  title: "name",
  named: "name",
  fuzzy: "name",
  fields: "details",
  fulltext: "text",
  keyword: "text",
  semantic: "meaning",
}
const REASON_ORDER = ["name", "details", "text", "meaning"]

export function matchReasons(sources: string[]): string[] {
  const reasons = new Set(sources.map((source) => REASON_OF[source]).filter(Boolean))
  return REASON_ORDER.filter((reason) => reasons.has(reason))
}

/** Results weaker than this (relative to the best) are hidden… */
export const WEAK_RESULT_THRESHOLD = 0.3
/** …but always keep at least this many. */
const MIN_RESULTS = 3

export function dropWeakResults<T extends { confidence: number }>(results: T[]): T[] {
  return results.filter((result, index) => index < MIN_RESULTS || result.confidence >= WEAK_RESULT_THRESHOLD)
}
