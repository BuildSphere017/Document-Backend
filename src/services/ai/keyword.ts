import { prisma } from "../../config/prisma.js"
import type { Role } from "@prisma/client"
import { visibleCategoryIds, visibleDocumentWhere } from "../access.js"
import { KEYWORD_CANDIDATE_LIMIT, logSnippet } from "./shared.js"
import type { DocumentCandidate } from "./shared.js"
import { normalizeText, specificWords, queryPhrases } from "./intent.js"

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
  role: Role
): Promise<DocumentCandidate[]> {
  const allowed = await visibleCategoryIds(
    userId,
    role
  )

  const words = specificWords(query)

  const phrases = queryPhrases(query)

  if (
    words.length === 0 &&
    phrases.length === 0
  ) {
    return []
  }

  /*
   * Pre-filter in Postgres instead of loading every document's full text.
   * A document can only score > 0 below if at least one query word occurs
   * in one of these fields, so this filter does not change the ranking.
   */
  const searchFields = [
    "title",
    "fileName",
    "keyword",
    "description",
    "summary",
    "extractedText",
  ] as const

  const where: any = {
    deletedAt: null,
    status: "READY",
    ...visibleDocumentWhere(allowed),
    OR: words.flatMap((word) =>
      searchFields.map((field) => ({
        [field]: { contains: word, mode: "insensitive" },
      }))
    ),
  }

  const documents =
    await prisma.document.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      take: KEYWORD_CANDIDATE_LIMIT,
      select: {
        id: true,
        title: true,
        fileName: true,
        keyword: true,
        fileType: true,
        description: true,
        summary: true,
        extractedText: true,
      },
    })

  const results = documents
    .map((document) => {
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
        if (allText.includes(word)) {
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
        const escapedPhrase = phrase
          .replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")
          .replace(/\\s+/g, "\\\\s+")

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

        if (extractedText.includes(word)) {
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

      return {
        ...document,
        score,
        matchedTerms,
        phraseMatches,
      }
    })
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
