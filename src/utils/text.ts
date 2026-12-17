/*
 * Text helpers for AI-generated summaries.
 */

/** Ends of sentences (not decimals like "156.00") and line breaks. */
const SENTENCE_END = /[.!?।](?=\s|$)|\n/g

/**
 * Shorten text to at most `max` characters, ending at the last complete
 * sentence (or line) when that keeps at least half of the allowance;
 * otherwise cut at a word boundary and add "…".
 */
export function clipToSentence(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed

  const head = trimmed.slice(0, max)

  let cut = -1
  for (const match of head.matchAll(SENTENCE_END)) {
    const index = match.index ?? 0
    cut = match[0] === "\n" ? index : index + 1
  }

  if (cut >= max * 0.5) return head.slice(0, cut).trimEnd()

  const space = head.lastIndexOf(" ")
  return `${(space >= max * 0.5 ? head.slice(0, space) : head).trimEnd()}…`
}

/** Longest summary the pipeline stores. */
export const SUMMARY_MAX_CHARS_STORED = 1200

/**
 * Summaries stored before clipToSentence existed were cut at exactly
 * SUMMARY_MAX_CHARS_STORED characters, often mid-sentence. Trim such a
 * summary back to its last complete sentence for display. Shorter
 * summaries, and ones that already end a sentence, are returned as-is.
 */
export function tidyStoredSummary(text: string | null | undefined): string {
  const trimmed = (text ?? "").trim()
  if (
    trimmed.length < SUMMARY_MAX_CHARS_STORED - 20 ||
    /[.!?।)]$/.test(trimmed)
  ) {
    return trimmed
  }
  return clipToSentence(trimmed, trimmed.length - 1)
}
