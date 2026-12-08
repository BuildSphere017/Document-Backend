import { getAIProvider } from "../../ai/ai.provider.js"
import { logSnippet } from "./shared.js"

/**
 * Embedding cache.
 *
 * Prevents repeated embedding calls for the same search question.
 */
export const embedCache = new Map<string, number[]>()

export const EMBED_CACHE_MAX = 500

export async function embedCached(text: string): Promise<number[]> {
  const key = text.trim().toLowerCase()

  const cached = embedCache.get(key)

  if (cached) {
    console.log(
      `[ai:embed] cache hit for "${logSnippet(key)}"`
    )

    return cached
  }

  const ai = getAIProvider()

  let embedding: number[] | undefined

  try {
    ;[embedding] = await ai.embed([text])
  } catch (err: any) {
    /*
     * Log the provider's real reason (e.g. API_KEY_INVALID)
     * and fall back to keyword-only search instead of
     * failing the whole request.
     */
    console.error(
      `[ai:embed] failed (status ${err?.response?.status ?? "n/a"}):`,
      JSON.stringify(
        err?.response?.data?.error ?? err?.message ?? err
      )
    )

    return []
  }

  if (embedding && embedding.length > 0) {
    if (embedCache.size >= EMBED_CACHE_MAX) {
      embedCache.clear()
    }

    embedCache.set(key, embedding)
  }

  return embedding ?? []
}
