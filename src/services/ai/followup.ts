import { quickComplete } from "../../ai/ai.provider.js"
import { logSnippet } from "./shared.js"

/**
 * Conversation-aware search: a follow-up such as "and its drying time?"
 * is rewritten into a standalone query ("BITUPOXY drying time") before
 * retrieval, using the last few turns of the chat.
 */

export interface ChatTurn {
  role: "user" | "assistant"
  content: string
}

/** Last 3 exchanges, each message capped, newest last. */
export function recentHistory(history: ChatTurn[] | undefined, maxMessages = 6, maxChars = 1000): ChatTurn[] {
  return (history ?? [])
    .filter((turn) => turn && (turn.role === "user" || turn.role === "assistant") && turn.content?.trim())
    .slice(-maxMessages)
    .map((turn) => ({ role: turn.role, content: turn.content.trim().slice(0, maxChars) }))
}

const FOLLOWUP_START =
  /^(and|also|or|but|then|so|what about|how about|same|aur|or phir|phir|toh|to|uska|iska|unka|inka)\b/i

const REFERENCE_WORDS = new Set([
  // English
  "it", "its", "it's", "this", "that", "these", "those", "they", "them", "their",
  "he", "she", "his", "her", "same", "above", "previous", "former", "latter",
  "one", "ones",
  // Hindi / Hinglish (romanised)
  "uska", "iska", "unka", "inka", "uski", "iski", "unki", "inki", "uske", "iske",
  "wo", "woh", "vo", "ye", "yeh", "isme", "usme", "inme", "unme", "isse", "usse",
  // Devanagari
  "उसका", "इसका", "उनका", "इनका", "उसकी", "इसकी", "वो", "वह", "ये", "यह", "इसमें", "उसमें",
])

/**
 * Does this question depend on earlier turns? Only true when there is a
 * previous user message and the question is short or refers back.
 */
export function looksLikeFollowUp(question: string, history: ChatTurn[] | undefined): boolean {
  const hasPrevious = (history ?? []).some((turn) => turn.role === "user" && turn.content?.trim())
  if (!hasPrevious) return false

  const text = question.trim().toLowerCase()
  if (!text) return false

  if (FOLLOWUP_START.test(text)) return true

  const words = text.split(/[\s,.?!;:()"']+/u).filter(Boolean)
  if (words.length <= 3) return true

  return words.some((word) => REFERENCE_WORDS.has(word))
}

/** Clean the model's rewrite; null when it isn't usable. */
export function cleanRewrite(text: string | null | undefined, original: string): string | null {
  if (!text) return null
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean)
    ?.replace(/^(query|standalone query|rewritten)\s*:\s*/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim()

  if (!line || line.length > 300) return null
  if (line.toLowerCase() === original.trim().toLowerCase()) return null
  return line
}

/**
 * Rewrite a follow-up into a standalone search query. Returns the original
 * question when it isn't a follow-up or the rewrite fails. Never throws.
 */
export async function standaloneQuery(
  question: string,
  history: ChatTurn[] | undefined,
  signal?: AbortSignal
): Promise<string> {
  const recent = recentHistory(history)
  if (!looksLikeFollowUp(question, recent)) return question

  const transcript = recent
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content.slice(0, 600)}`)
    .join("\n")

  try {
    const text = await quickComplete(
      "Rewrite the user's latest message into one standalone search query for a company document library. " +
        "Resolve references like it/this/that/uska/iska using the conversation. " +
        "Keep product names, codes, numbers, party names and the user's language. " +
        "Output only the query, nothing else.",
      `CONVERSATION:\n${transcript}\n\nLATEST MESSAGE: ${question}`,
      { timeoutMs: 5_000, maxOutputTokens: 100, signal }
    )

    const rewritten = cleanRewrite(text, question)
    if (rewritten) {
      console.log(`[ai:followup] "${logSnippet(question)}" → "${logSnippet(rewritten)}"`)
      return rewritten
    }
  } catch (error: any) {
    console.warn("[ai:followup] rewrite skipped:", error?.message ?? String(error))
  }

  return question
}
