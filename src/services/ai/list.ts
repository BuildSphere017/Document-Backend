import type { Role } from "@prisma/client"
import { keywordMatch } from "./keyword.js"
import { isStrongDocumentMatch, makeAIResults } from "./ranking.js"
import {
  extractQueryIntent,
  preferTitledSubjectMatches,
  satisfiesQueryIntent,
  subjectInTitle,
} from "./intent.js"
import type { ListRequest } from "./intent.js"
import type { AllowedCategories, ChunkHit, DocumentCandidate } from "./shared.js"

/** Items searched at the same time (each runs a few small queries). */
const ITEM_CONCURRENCY = 4
/** Documents kept per requested item (e.g. "premix" + "premix superior"). */
const DOCS_PER_ITEM = 2

export interface ListItemResult {
  item: string
  documents: DocumentCandidate[]
}

async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      out[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * Search every item of a list request on its own, with the same rules as a
 * single document request ("tds of <item>").
 */
export async function findListDocuments(
  list: ListRequest,
  userId: string,
  role: Role,
  allowed: AllowedCategories,
  signal?: AbortSignal
): Promise<ListItemResult[]> {
  const prefix = list.typeTerms.join(" ")

  return mapLimited(list.items, ITEM_CONCURRENCY, async (item) => {
    signal?.throwIfAborted()

    const query = prefix ? `${prefix} of ${item}` : item
    const intent = extractQueryIntent(query)
    const candidates = await keywordMatch(query, userId, role, allowed)

    const matches = preferTitledSubjectMatches(
      candidates.filter(
        (doc) => isStrongDocumentMatch(doc) && satisfiesQueryIntent(doc, intent, query)
      ),
      intent
    )

    // Documents named after the item first, then by keyword score.
    matches.sort(
      (a, b) =>
        Number(subjectInTitle(b, intent)) - Number(subjectInTitle(a, intent)) ||
        b.score - a.score
    )

    return { item, documents: matches.slice(0, DOCS_PER_ITEM) }
  })
}

/** "TDS" / "TDS and COA" / "documents" for the answer text. */
function typeLabel(typeTerms: string[]): string {
  if (typeTerms.length === 0) return "documents"
  return typeTerms.map((term) => (term.length <= 4 ? term.toUpperCase() : term)).join(" ")
}

/** The chat answer: what was found per item, then what was not. */
export function formatListAnswer(
  list: ListRequest,
  results: ListItemResult[]
): string {
  const label = typeLabel(list.typeTerms)
  const found = results.filter((r) => r.documents.length > 0)
  const missing = results.filter((r) => r.documents.length === 0)

  if (found.length === 0) {
    return [
      `I couldn't find the ${label} for any of these ${results.length} items in your library.`,
      "",
      "They may not be uploaded yet, or may be named differently. Try one item on its own, or check the spelling.",
    ].join("\n")
  }

  const lines: string[] = [
    `Found the ${label} for ${found.length} of ${results.length} items:`,
    "",
  ]

  results.forEach((result, index) => {
    if (!result.documents.length) return
    lines.push(
      `${index + 1}. ${result.item} — ${result.documents.map((d) => d.title).join(", ")}`
    )
  })

  if (missing.length) {
    lines.push("", `Not found (${missing.length}):`)
    for (const result of missing) {
      lines.push(`- ${result.item}`)
    }
    lines.push(
      "",
      "These may not be uploaded yet, or may be named differently. Try one of them on its own or check the spelling."
    )
  }

  lines.push("", "The documents are listed below.")
  return lines.join("\n")
}

/** Document cards for every found document, all shown (no relevance cut). */
export function listResultCards(results: ListItemResult[]) {
  const seen = new Set<string>()
  const documents: DocumentCandidate[] = []
  for (const result of results) {
    for (const doc of result.documents) {
      if (seen.has(doc.id)) continue
      seen.add(doc.id)
      documents.push(doc)
    }
  }

  const hits: ChunkHit[] = documents.map((doc) => ({
    chunkId: `document-${doc.id}`,
    documentId: doc.id,
    content: doc.summary ?? doc.description ?? "",
    page: null,
    distance: 0.5,
    title: doc.title,
    fileName: doc.fileName,
    fileType: String(doc.fileType),
    categoryId: null,
  }))

  // Every card answers a requested item, so none is "related"/hidden.
  return makeAIResults(hits, [], documents, hits.length).map((result) => ({
    ...result,
    confidence: 1,
    relevance: "best" as const,
  }))
}
