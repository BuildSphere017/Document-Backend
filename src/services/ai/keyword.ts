import { prisma } from "../../config/prisma.js"
import type { Prisma, Role } from "@prisma/client"
import { visibleDocumentWhere } from "../access.js"
import {
  KEYWORD_CANDIDATE_LIMIT,
  SEARCHABLE_DOCUMENT_WHERE,
  logSnippet,
} from "./shared.js"
import type { AllowedCategories, DocumentCandidate } from "./shared.js"
import { normalizeText, specificWords, queryPhrases } from "./intent.js"
import { resolveAllowed } from "./retrieval.js"

/**
 * Only this much of each candidate's extracted text is loaded into Node
 * for scoring (whole-word presence is still checked on the full text in SQL).
 */
export const KEYWORD_TEXT_PREFIX_CHARS = 20_000

/**
 * Candidate tiers, most relevant first: a document matching in its name is
 * collected before one matching only in its description, and both before
 * one matching only somewhere in its text. Within a tier, newest first.
 */
const CANDIDATE_TIERS = [
  ["title", "fileName", "keyword"],
  ["description", "summary"],
  ["extractedText"],
] as const

/** Regex-escape a literal string. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

type ScoredFields = Pick<
  DocumentCandidate,
  "title" | "fileName" | "keyword" | "description" | "summary" | "extractedText"
>

/**
 * Score one document for the query's words / phrases.
 * `fullTextWords`: words known (from SQL) to occur anywhere in the full
 * extracted text, which may be longer than the loaded prefix.
 */
export function scoreKeywordDocument(
  document: ScoredFields,
  words: string[],
  phrases: string[],
  fullTextWords: ReadonlySet<string> = new Set()
): { score: number; matchedTerms: string[]; phraseMatches: string[] } {
  const title = normalizeText(
    document.title
  )

  const fileName = normalizeText(
    document.fileName
  )

  const keyword = normalizeText(
    document.keyword
  )

  const description = normalizeText(
    document.description
  )

  const summary = normalizeText(
    document.summary
  )

  const extractedText = normalizeText(
    document.extractedText
  )

  const inText = (word: string) =>
    extractedText.includes(word) || fullTextWords.has(word)

  const allText = [
    title,
    fileName,
    keyword,
    description,
    summary,
    extractedText,
  ].join(" ")

  const matchedTerms: string[] = []

  for (const word of words) {
    if (allText.includes(word) || fullTextWords.has(word)) {
      matchedTerms.push(word)
    }
  }

  const phraseMatches: string[] = []

  for (const phrase of phrases) {
    if (
      phrase.length >= 4 &&
      allText.includes(phrase)
    ) {
      phraseMatches.push(phrase)
    }
  }

  let score = 0

  /*
   * Exact identity phrase matches are much stronger than a
   * generic mention in extracted text. This is especially
   * important for product names that share prefixes, e.g.
   * "MAK PREMIX" vs "MAK PREMIX INSTANT".
   */
  for (const phrase of phrases) {
    const escapedPhrase = escapeRegExp(phrase)
      .replace(/\s+/g, "\\s+")

    const identityPattern = new RegExp(
      `(?:^|\\s)${escapedPhrase}(?:$|\\s)`,
      "i"
    )

    if (
      identityPattern.test(title) ||
      identityPattern.test(fileName) ||
      identityPattern.test(keyword)
    ) {
      score += 150
    }
  }

  /*
   * Exact phrase matches.
   */
  for (const phrase of phraseMatches) {
    score += 30

    if (title.includes(phrase)) {
      score += 100
    }

    if (fileName.includes(phrase)) {
      score += 80
    }

    if (keyword.includes(phrase)) {
      score += 60
    }

    if (summary.includes(phrase)) {
      score += 25
    }

    if (extractedText.includes(phrase)) {
      score += 15
    }
  }

  /*
   * Individual term matches.
   */
  for (const word of matchedTerms) {
    score += 5

    if (title.includes(word)) {
      score += 40
    }

    if (fileName.includes(word)) {
      score += 30
    }

    if (keyword.includes(word)) {
      score += 25
    }

    if (description.includes(word)) {
      score += 10
    }

    if (summary.includes(word)) {
      score += 10
    }

    if (inText(word)) {
      score += 5
    }
  }

  /*
   * Extra bonus when all meaningful
   * query terms are found.
   */
  if (
    words.length > 1 &&
    matchedTerms.length === words.length
  ) {
    score += 100
  }

  return { score, matchedTerms, phraseMatches }
}

/**
 * Generic lexical search.
 *
 * Searches:
 *
 * - title
 * - filename
 * - keyword
 * - description
 * - summary
 * - extracted text
 */
export async function keywordMatch(
  query: string,
  userId: string,
  role: Role,
  allowedCategories?: AllowedCategories
): Promise<DocumentCandidate[]> {
  const words = specificWords(query)

  const phrases = queryPhrases(query)

  // Phrases are built from the words: no words means nothing can match.
  if (words.length === 0) {
    return []
  }

  const allowed = await resolveAllowed(
    allowedCategories,
    userId,
    role
  )

  /*
   * Pre-filter in Postgres instead of loading every document's full text.
   * A document can only score > 0 below if at least one query word occurs
   * in one of these fields, so this filter does not change the ranking.
   * Candidates are collected tier by tier (name matches first) so a
   * relevant older document isn't crowded out by recent text-only matches.
   */
  const base: Prisma.DocumentWhereInput = {
    deletedAt: null,
    ...visibleDocumentWhere(allowed),
  }

  const ids: string[] = []

  for (const fields of CANDIDATE_TIERS) {
    const remaining = KEYWORD_CANDIDATE_LIMIT - ids.length
    if (remaining <= 0) break

    const tier = await prisma.document.findMany({
      where: {
        AND: [
          base,
          SEARCHABLE_DOCUMENT_WHERE,
          ...(ids.length ? [{ id: { notIn: ids } }] : []),
          {
            OR: words.flatMap((word) =>
              fields.map((field) => ({
                [field]: { contains: word, mode: "insensitive" as const },
              }))
            ),
          },
        ],
      },
      orderBy: { updatedAt: "desc" },
      take: remaining,
      select: { id: true },
    })

    for (const { id } of tier) ids.push(id)
  }

  if (!ids.length) {
    console.log(`[ai:keyword] "${logSnippet(query)}" => no matches`)
    return []
  }

  /*
   * Load the candidates with only a bounded prefix of their text; which
   * query words occur anywhere in the full text is computed in SQL.
   */
  const documents = await prisma.$queryRawUnsafe<
    Array<Omit<DocumentCandidate, "score" | "matchedTerms" | "phraseMatches"> & { textWords: string[] | null }>
  >(
    `
    SELECT
      d.id,
      d.title,
      d."fileName",
      d.keyword,
      d."fileType"::text AS "fileType",
      d.description,
      d.summary,
      left(d."extractedText", $2::int) AS "extractedText",
      ARRAY(
        SELECT w FROM unnest($3::text[]) AS w
        WHERE strpos(lower(coalesce(d."extractedText", '')), w) > 0
      ) AS "textWords"
    FROM "Document" d
    WHERE d.id = ANY($1::text[])
    `,
    ids,
    KEYWORD_TEXT_PREFIX_CHARS,
    words
  )

  const results = documents
    .map(({ textWords, ...document }) => ({
      ...document,
      ...scoreKeywordDocument(
        document,
        words,
        phrases,
        new Set(textWords ?? [])
      ),
    }))
    .filter(
      (document) => document.score > 0
    )
    .sort(
      (a, b) => b.score - a.score
    )

  console.log(
    `[ai:keyword] "${logSnippet(query)}" =>`,
    results
      .slice(0, 8)
      .map(
        (result) =>
          `${result.title} (${result.score})`
      )
      .join(", ")
  )

  return results
}
