import { env } from "../../config/env.js"
import { quickComplete } from "../../ai/ai.provider.js"
import { logSnippet } from "./shared.js"
import type { ChunkHit } from "./shared.js"

/**
 * Second-stage rerank: an LLM scores each candidate passage 0–10 for how
 * well it answers the question, and only the best are sent to the answer.
 * Optional — any failure or timeout keeps the fused order.
 *
 * AI_RERANK=true|false (default: on when AI_PROVIDER=gemini).
 */

const RERANK_TIMEOUT_MS = 8_000
const SNIPPET_CHARS = 400
/** Max passages sent for scoring (keeps each rerank call small and cheap). */
const MAX_RERANK_INPUT = 20
/** Passages scoring below this are dropped (if enough remain). */
const MIN_SCORE = 3

export function rerankEnabled(): boolean {
  const flag = (process.env.AI_RERANK ?? "").trim().toLowerCase()
  if (flag === "false" || flag === "0" || flag === "off") return false
  if (flag === "true" || flag === "1" || flag === "on") return true
  return env.ai.provider === "gemini"
}

/**
 * Parse the model's JSON into one score per passage (index 0 = passage 1).
 * Accepts {"scores":[{"i":1,"s":7}]}, {"scores":[7,3]} or a bare array.
 * Missing / invalid entries become -1.
 */
export function parseRerankScores(text: string, count: number): number[] {
  const scores = new Array<number>(count).fill(-1)

  let data: unknown
  try {
    const start = text.search(/[[{]/)
    data = JSON.parse(start > 0 ? text.slice(start) : text)
  } catch {
    return scores
  }

  const list = Array.isArray(data)
    ? data
    : Array.isArray((data as any)?.scores)
      ? (data as any).scores
      : []

  list.forEach((entry: any, position: number) => {
    let index: number
    let score: number

    if (typeof entry === "number") {
      index = position
      score = entry
    } else {
      index = Number(entry?.i ?? entry?.index ?? entry?.id) - 1
      score = Number(entry?.s ?? entry?.score)
    }

    if (Number.isInteger(index) && index >= 0 && index < count && Number.isFinite(score)) {
      scores[index] = Math.max(0, Math.min(10, score))
    }
  })

  return scores
}

/**
 * Order hits by score (ties keep the original order), drop weak ones and
 * keep at most `keep`. If too few pass the bar, the best `minKeep` are kept
 * anyway so the answer step still has context to judge.
 * If every score is missing, the original order is returned unchanged.
 */
export function applyRerank<T>(hits: T[], scores: number[], keep: number, minKeep = 3): T[] {
  if (scores.every((score) => score < 0)) return hits.slice(0, keep)

  const ordered = hits
    .map((hit, index) => ({ hit, index, score: scores[index] ?? -1 }))
    .sort((a, b) => b.score - a.score || a.index - b.index)

  const strong = ordered.filter((item) => item.score >= MIN_SCORE)
  const chosen = strong.length >= minKeep ? strong : ordered.slice(0, minKeep)

  return chosen.slice(0, keep).map((item) => item.hit)
}

const SNIPPET_STOPWORDS = new Set([
  "what", "which", "who", "how", "the", "and", "for", "are", "was", "with", "from", "this",
  "that", "does", "about", "tell", "show", "give", "kya", "hai", "kitna", "kitni", "batao",
  "dikhao", "ka", "ki", "ke", "mein",
])

/**
 * The `size` characters of `content` that best cover the question's words.
 * Words already in the title ("MAK", "PREMIX") are ignored: the title is shown
 * anyway, and they would pull the window to the start of every passage. So for
 * "shelf life of MAK Premix" the window lands on "SHELF LIFE 12 months …" even
 * when that line is far into the passage.
 */
export function focusedSnippet(content: string, question: string, title = "", size = SNIPPET_CHARS): string {
  const text = content.replace(/\s+/g, " ").trim()
  if (text.length <= size) return text

  const titleWords = new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u))
  const words = [
    ...new Set(
      question
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 3 && !SNIPPET_STOPWORDS.has(word) && !titleWords.has(word))
    ),
  ]
  if (!words.length) return text.slice(0, size)

  const lower = text.toLowerCase()
  const lead = Math.floor(size / 4)
  let bestStart = 0
  let bestScore = 0

  for (const word of words) {
    for (let at = lower.indexOf(word); at !== -1; at = lower.indexOf(word, at + 1)) {
      const start = Math.max(0, Math.min(at - lead, text.length - size))
      const window = lower.slice(start, start + size)
      const score = words.filter((w) => window.includes(w)).length
      if (score > bestScore) {
        bestScore = score
        bestStart = start
      }
    }
  }

  const snippet = text.slice(bestStart, bestStart + size)
  return `${bestStart > 0 ? "…" : ""}${snippet}${bestStart + size < text.length ? "…" : ""}`
}

/** Rerank `hits` for `question`; returns at most `keep` hits. Never throws. */
export async function rerankHits(
  question: string,
  hits: ChunkHit[],
  keep = 8,
  signal?: AbortSignal
): Promise<ChunkHit[]> {
  if (hits.length <= keep || !rerankEnabled()) return hits.slice(0, keep)

  const candidates = hits.slice(0, MAX_RERANK_INPUT)
  const passages = candidates
    .map(
      (hit, index) =>
        `[${index + 1}] ${hit.title}${hit.page ? ` (page ${hit.page})` : ""}\n${focusedSnippet(
          hit.content ?? "",
          question,
          hit.title ?? ""
        )}`
    )
    .join("\n\n")

  const started = Date.now()

  try {
    const text = await quickComplete(
      "You rank document passages for a company document search. " +
        "For each passage, score 0-10 how directly it helps answer the question " +
        "(10 = contains the answer, 0 = unrelated). Judge relevance only. " +
        'Reply with JSON only: {"scores":[{"i":1,"s":7}, ...]} covering every passage.',
      `QUESTION: ${question}\n\nPASSAGES:\n\n${passages}`,
      { json: true, timeoutMs: RERANK_TIMEOUT_MS, maxOutputTokens: 1024, signal }
    )

    if (!text) return hits.slice(0, keep)

    const reranked = applyRerank(candidates, parseRerankScores(text, candidates.length), keep)
    console.log(
      `[ai:rerank] "${logSnippet(question)}" ${candidates.length}→${reranked.length} in ${Date.now() - started}ms`
    )
    return reranked
  } catch (error: any) {
    console.warn(`[ai:rerank] skipped (${Date.now() - started}ms):`, error?.message ?? String(error))
    return hits.slice(0, keep)
  }
}
