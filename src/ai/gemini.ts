import { env } from "../config/env.js"

const GEMINI_BASE = "https://generativelanguage.googleapis.com"

/** True when Gemini calls should go through the relay. */
export function usingGeminiRelay(): boolean {
  return Boolean(env.ai.geminiRelayUrl && env.ai.geminiRelaySecret)
}

/**
 * Build a Gemini URL for `path` (e.g. "v1beta/models/x:generateContent?alt=sse").
 * With a relay configured, the request goes to the relay, which forwards it
 * to Gemini from a supported region.
 */
export function geminiUrl(path: string): string {
  const clean = path.replace(/^\/+/, "")

  if (usingGeminiRelay()) {
    const relay = env.ai.geminiRelayUrl.replace(/\/+$/, "")
    return `${relay}?path=${encodeURIComponent(clean)}`
  }

  return `${GEMINI_BASE}/${clean}`
}

/** Headers for a Gemini request (API key, plus the relay secret when relayed). */
export function geminiRequestHeaders(): Record<string, string> {
  if (!env.ai.geminiApiKey) {
    throw new Error("GEMINI_API_KEY is not configured")
  }

  return {
    "x-goog-api-key": env.ai.geminiApiKey,
    "Content-Type": "application/json",
    ...(usingGeminiRelay() ? { "x-relay-secret": env.ai.geminiRelaySecret } : {}),
  }
}
