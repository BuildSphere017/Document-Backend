import { geminiRequestHeaders, geminiUrl } from "./gemini.js"
import axios from "axios"
import { env } from "../config/env.js"
import { createNdjsonParser, createSseParser } from "../services/ai/stream.js"
import { retryAsync } from "./retry.js"

/** Vector size of DocumentChunk.embedding (see prisma/schema.prisma). */
export const EMBEDDING_DIMENSIONS = 768

/** Request timeouts so a hung provider can't block requests forever. */
const TIMEOUT_MS = 30_000
const VISION_TIMEOUT_MS = 90_000

/** Gemini accepts at most 100 requests per batchEmbedContents call. */
const GEMINI_BATCH_LIMIT = 100

/**
 * Sanitised provider error. Unlike a raw AxiosError it carries no request
 * config or headers (which contain API keys), so it is safe to log.
 * Keeps a minimal `response` shape for callers that check the status.
 */
export class AIProviderError extends Error {
  status?: number
  response?: { status?: number; data: { error: { message: string } } }

  constructor(message: string, status?: number) {
    super(message)
    this.name = "AIProviderError"
    this.status = status
    this.response = { status, data: { error: { message } } }
  }
}

function toProviderError(err: any): AIProviderError {
  if (err instanceof AIProviderError) return err

  const status: number | undefined = err?.response?.status
  const providerMessage =
    err?.response?.data?.error?.message ??
    err?.response?.data?.error ??
    err?.message ??
    "AI provider request failed"

  const timedOut = err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT"

  return new AIProviderError(
    timedOut
      ? "AI provider request timed out"
      : `AI provider error${status ? ` (${status})` : ""}: ${String(providerMessage).slice(0, 300)}`,
    status,
  )
}

/**
 * Retry only temporary provider errors (network errors, 408/429/5xx) with
 * exponential backoff + jitter, honouring Retry-After (see retry.ts).
 * Always throws a sanitised AIProviderError.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3
): Promise<T> {
  try {
    return await retryAsync(fn, { attempts, label: "[ai]" })
  } catch (err) {
    throw toProviderError(err)
  }
}

/** Idle timeout for streamed answers (time without any new data). */
const STREAM_IDLE_TIMEOUT_MS = 60_000

/**
 * POST a request whose response body is streamed, feeding decoded text to
 * `onText`. Errors are sanitised (no headers / API keys).
 */
async function postStream(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  onText: (text: string) => void,
  signal?: AbortSignal
): Promise<void> {
  let response
  try {
    response = await axios.post(url, body, {
      headers,
      responseType: "stream",
      timeout: STREAM_IDLE_TIMEOUT_MS,
      signal,
    })
  } catch (err: any) {
    // On errors the body is a stream too; read a little of it for the message.
    const errorStream = err?.response?.data
    if (errorStream && typeof errorStream.on === "function") {
      let text = ""
      try {
        for await (const chunk of errorStream as AsyncIterable<Buffer>) {
          text += chunk.toString("utf8")
          if (text.length > 2000) break
        }
        err.response.data = JSON.parse(text)
      } catch {
        err.response.data = { error: { message: text.slice(0, 300) } }
      }
    }
    throw toProviderError(err)
  }

  const decoder = new TextDecoder()

  try {
    for await (const chunk of response.data as AsyncIterable<Buffer>) {
      onText(decoder.decode(chunk, { stream: true }))
    }
    onText(decoder.decode())
  } catch (err) {
    if (signal?.aborted) return
    throw toProviderError(err)
  }
}

export interface AIProvider {
  embed(texts: string[]): Promise<number[][]>

  chat(
    system: string,
    user: string
  ): Promise<string>

  /**
   * Stream the answer: `onDelta` receives text as it is generated.
   * Resolves with the full text. Providers without it fall back to chat().
   */
  chatStream?(
    system: string,
    user: string,
    onDelta: (text: string) => void,
    signal?: AbortSignal
  ): Promise<string>

  vision?(
    imageBase64: string,
    mimeType: string
  ): Promise<string>
}

/**
 * Gemini API headers.
 *
 * IMPORTANT:
 * The API key is intentionally NOT placed in the URL.
 */
function geminiHeaders() {
  return geminiRequestHeaders()
}

/**
 * Google Gemini
 *
 * Chat/vision model is configurable through:
 *
 * GEMINI_CHAT_MODEL
 *
 * Recommended:
 * GEMINI_CHAT_MODEL=gemini-2.5-flash
 */
const gemini: AIProvider = {
  /**
   * Generate embeddings.
   *
   * Uses gemini-embedding-001 with
   * outputDimensionality = 768.
   *
   * This MUST stay 768 because the
   * DocumentChunk vector column is
   * configured for 768 dimensions.
   */
  async embed(texts) {
    if (!env.ai.geminiApiKey) {
      throw new Error(
        "GEMINI_API_KEY is not configured"
      )
    }

    const out: number[][] = []

    // One HTTP call per batch instead of one per text.
    for (let i = 0; i < texts.length; i += GEMINI_BATCH_LIMIT) {
      const batch = texts.slice(i, i + GEMINI_BATCH_LIMIT)

      const { data } = await withRetry(() =>
        axios.post(
          geminiUrl("v1beta/models/gemini-embedding-001:batchEmbedContents"),
          {
            requests: batch.map((text) => ({
              model: "models/gemini-embedding-001",
              content: { parts: [{ text }] },
              outputDimensionality: EMBEDDING_DIMENSIONS,
            })),
          },
          {
            headers: geminiHeaders(),
            timeout: TIMEOUT_MS,
          }
        )
      )

      const embeddings: { values?: number[] }[] =
        data?.embeddings ?? []

      if (embeddings.length !== batch.length) {
        throw new AIProviderError(
          "Gemini embedding response did not contain one embedding per input"
        )
      }

      for (const e of embeddings) {
        if (!Array.isArray(e?.values)) {
          throw new AIProviderError(
            "Gemini embedding response did not contain embedding values"
          )
        }

        out.push(e.values)
      }
    }

    return out
  },

  /**
   * Gemini text chat.
   */
  async chat(system, user) {
    if (!env.ai.geminiApiKey) {
      throw new Error(
        "GEMINI_API_KEY is not configured"
      )
    }

    const model =
      env.ai.geminiChatModel

    if (!model) {
      throw new Error(
        "GEMINI_CHAT_MODEL is not configured"
      )
    }

    const { data } = await withRetry(() =>
      axios.post(
        geminiUrl(`v1beta/models/${model}:generateContent`),
        {
          systemInstruction: {
            parts: [
              {
                text: system,
              },
            ],
          },

          contents: [
            {
              role: "user",
              parts: [
                {
                  text: user,
                },
              ],
            },
          ],
        },
        {
          headers: geminiHeaders(),
          timeout: TIMEOUT_MS,
        }
      )
    )

    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map(
          (part: any) =>
            part?.text ?? ""
        )
        .join("")
        .trim() ?? ""

    if (!text) {
      const finishReason =
        data?.candidates?.[0]?.finishReason

      throw new Error(
        `Gemini returned an empty response${
          finishReason
            ? ` (${finishReason})`
            : ""
        }`
      )
    }

    return text
  },

  /**
   * Gemini streamed chat (streamGenerateContent with SSE).
   */
  async chatStream(system, user, onDelta, signal) {
    if (!env.ai.geminiApiKey) {
      throw new Error("GEMINI_API_KEY is not configured")
    }

    const model = env.ai.geminiChatModel
    if (!model) {
      throw new Error("GEMINI_CHAT_MODEL is not configured")
    }

    let full = ""
    let finishReason: string | undefined

    const parser = createSseParser((payload) => {
      let data: any
      try {
        data = JSON.parse(payload)
      } catch {
        return
      }

      const candidate = data?.candidates?.[0]
      finishReason = candidate?.finishReason ?? finishReason

      const text: string =
        candidate?.content?.parts?.map((part: any) => part?.text ?? "").join("") ?? ""

      if (text) {
        full += text
        onDelta(text)
      }
    })

    await postStream(
      geminiUrl(`v1beta/models/${model}:streamGenerateContent?alt=sse`),
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
      },
      geminiHeaders(),
      (text) => parser.push(text),
      signal
    )
    parser.end()

    if (!full.trim() && !signal?.aborted) {
      throw new Error(
        `Gemini returned an empty response${finishReason ? ` (${finishReason})` : ""}`
      )
    }

    return full
  },

  /**
   * Gemini Vision.
   *
   * Used for:
   * - images
   * - scanned PDF pages
   * - documents where normal text extraction fails
   */
  async vision(
    imageBase64,
    mimeType
  ) {
    if (!env.ai.geminiApiKey) {
      throw new Error(
        "GEMINI_API_KEY is not configured"
      )
    }

    const model =
      env.ai.geminiChatModel

    if (!model) {
      throw new Error(
        "GEMINI_CHAT_MODEL is not configured"
      )
    }

    const { data } = await withRetry(() =>
      axios.post(
        geminiUrl(`v1beta/models/${model}:generateContent`),
        {
          contents: [
            {
              role: "user",

              parts: [
                {
                  text:
                    "Extract ALL readable text from this image exactly as written. " +
                    "Preserve numbers, labels, headings, tables and Hindi/Devanagari text. " +
                    "Preserve the original wording as accurately as possible. " +
                    "Output only the extracted text. " +
                    "Do not add explanations or commentary. " +
                    "If there is no readable text, return an empty response.",
                },

                {
                  inline_data: {
                    mime_type:
                      mimeType,
                    data:
                      imageBase64,
                  },
                },
              ],
            },
          ],
        },
        {
          headers: geminiHeaders(),
          timeout: VISION_TIMEOUT_MS,
        }
      )
    )

    return (
      data?.candidates?.[0]?.content?.parts
        ?.map(
          (part: any) =>
            part?.text ?? ""
        )
        .join("")
        .trim() ?? ""
    )
  },
}

/**
 * Ollama
 *
 * Kept for local development only.
 */
const ollama: AIProvider = {
  async embed(texts) {
    const out: number[][] = []

    for (const text of texts) {
      const { data } = await withRetry(() =>
        axios.post(
          `${env.ai.ollamaBaseUrl}/api/embeddings`,
          {
            model:
              env.ai.ollamaEmbedModel,
            prompt: text,
          },
          { timeout: TIMEOUT_MS }
        )
      )

      out.push(
        data.embedding as number[]
      )
    }

    return out
  },

  async chat(system, user) {
    const { data } = await withRetry(() =>
      axios.post(
        `${env.ai.ollamaBaseUrl}/api/chat`,
        {
          model:
            env.ai.ollamaChatModel,

          stream: false,

          messages: [
            {
              role: "system",
              content: system,
            },
            {
              role: "user",
              content: user,
            },
          ],
        },
        { timeout: TIMEOUT_MS }
      )
    )

    return (
      data.message?.content ?? ""
    )
  },

  async chatStream(system, user, onDelta, signal) {
    let full = ""

    const parser = createNdjsonParser((line) => {
      try {
        const text: string = JSON.parse(line)?.message?.content ?? ""
        if (text) {
          full += text
          onDelta(text)
        }
      } catch {
        /* ignore malformed lines */
      }
    })

    await postStream(
      `${env.ai.ollamaBaseUrl}/api/chat`,
      {
        model: env.ai.ollamaChatModel,
        stream: true,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      },
      { "Content-Type": "application/json" },
      (text) => parser.push(text),
      signal
    )
    parser.end()

    return full
  },
}

/**
 * OpenAI
 *
 * Kept as an optional provider.
 */
const openai: AIProvider = {
  async embed(texts) {
    if (!env.ai.openaiApiKey) {
      throw new Error(
        "OPENAI_API_KEY is not configured"
      )
    }

    const { data } = await withRetry(() =>
      axios.post(
        "https://api.openai.com/v1/embeddings",
        {
          model:
            "text-embedding-3-small",

          input: texts,

          // Must match the vector(768) column.
          dimensions: EMBEDDING_DIMENSIONS,
        },
        {
          headers: {
            Authorization:
              `Bearer ${env.ai.openaiApiKey}`,
          },
          timeout: TIMEOUT_MS,
        }
      )
    )

    return data.data.map(
      (
        item: {
          embedding: number[]
        }
      ) => item.embedding
    )
  },

  async chat(system, user) {
    if (!env.ai.openaiApiKey) {
      throw new Error(
        "OPENAI_API_KEY is not configured"
      )
    }

    const { data } = await withRetry(() =>
      axios.post(
        "https://api.openai.com/v1/chat/completions",
        {
          model: "gpt-4o-mini",

          messages: [
            {
              role: "system",
              content: system,
            },
            {
              role: "user",
              content: user,
            },
          ],
        },
        {
          headers: {
            Authorization:
              `Bearer ${env.ai.openaiApiKey}`,
          },
          timeout: TIMEOUT_MS,
        }
      )
    )

    return (
      data?.choices?.[0]
        ?.message?.content ?? ""
    )
  },

  async chatStream(system, user, onDelta, signal) {
    if (!env.ai.openaiApiKey) {
      throw new Error("OPENAI_API_KEY is not configured")
    }

    let full = ""

    const parser = createSseParser((payload) => {
      if (payload.trim() === "[DONE]") return
      try {
        const text: string = JSON.parse(payload)?.choices?.[0]?.delta?.content ?? ""
        if (text) {
          full += text
          onDelta(text)
        }
      } catch {
        /* ignore malformed events */
      }
    })

    await postStream(
      "https://api.openai.com/v1/chat/completions",
      {
        model: "gpt-4o-mini",
        stream: true,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      },
      {
        Authorization: `Bearer ${env.ai.openaiApiKey}`,
        "Content-Type": "application/json",
      },
      (text) => parser.push(text),
      signal
    )
    parser.end()

    return full
  },
}

/**
 * Available providers.
 */
const providers: Record<
  string,
  AIProvider
> = {
  ollama,
  gemini,
  openai,
}

/**
 * One short, single-attempt completion for helper steps (reranking,
 * follow-up rewriting). Gemini only; returns null for other providers or
 * when the provider isn't configured, so callers can skip the step.
 *
 * Model: GEMINI_FAST_MODEL (default gemini-3.5-flash-lite — cheap, no thinking).
 * Never retries — these steps are optional and must stay fast.
 */
/** Cheap model for background steps (rerank, rewrite, translate, field extraction). */
export function geminiFastModel(): string {
  return (process.env.GEMINI_FAST_MODEL || "gemini-3.5-flash-lite").trim()
}

let quickThinkingOff = true

/**
 * Does a 400 from the provider complain about the thinking config?
 * Only then is it safe to stop sending thinkingBudget for every call.
 */
export function isThinkingConfigError(err: any): boolean {
  if (err?.response?.status !== 400) return false

  const data = err?.response?.data
  let body = ""
  try {
    body = typeof data === "string" ? data : JSON.stringify(data ?? "")
  } catch {
    body = ""
  }

  return /thinking/i.test(`${body} ${err?.message ?? ""}`)
}

export async function quickComplete(
  system: string,
  user: string,
  opts: {
    json?: boolean
    timeoutMs?: number
    maxOutputTokens?: number
    /** Abort the request (e.g. the client disconnected). */
    signal?: AbortSignal
  } = {}
): Promise<string | null> {
  if (env.ai.provider !== "gemini" || !env.ai.geminiApiKey) return null

  const model = geminiFastModel()
  if (!model) return null

  const request = (withThinkingOff: boolean) =>
    axios.post(
      geminiUrl(`v1beta/models/${model}:generateContent`),
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: opts.maxOutputTokens ?? 512,
          ...(opts.json ? { responseMimeType: "application/json" } : {}),
          // Thinking would use up the small token budget and add latency.
          ...(withThinkingOff && quickThinkingOff ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
      },
      { headers: geminiHeaders(), timeout: opts.timeoutMs ?? 8_000, signal: opts.signal }
    )

  try {
    let response
    try {
      response = await request(true)
    } catch (err: any) {
      // Some models (e.g. gemini-3.5-flash-lite) reject thinkingBudget 0 with a
      // 400 about thinking: remember and retry without it. Other 400s (bad
      // input, too long…) must not switch it off for every later call.
      if (quickThinkingOff && isThinkingConfigError(err)) {
        quickThinkingOff = false
        response = await request(false)
      } else {
        throw err
      }
    }
    const { data } = response

    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((part: any) => part?.text ?? "")
        .join("")
        .trim() ?? ""

    return text || null
  } catch (err) {
    throw toProviderError(err)
  }
}

/**
 * Startup check: warn when the configured provider is likely to produce
 * vectors that don't fit the vector(768) column.
 */
export function checkEmbeddingConfig() {
  if (env.ai.provider === "ollama") {
    const model = env.ai.ollamaEmbedModel
    // nomic-embed-text is 768-d; other models usually are not.
    if (!/nomic-embed-text/i.test(model)) {
      console.warn(
        `[ai] WARNING: OLLAMA_EMBED_MODEL "${model}" may not produce ${EMBEDDING_DIMENSIONS}-dimension vectors. DocumentChunk.embedding is vector(${EMBEDDING_DIMENSIONS}).`
      )
    }
  }

  if (!providers[env.ai.provider]) {
    console.warn(`[ai] WARNING: unsupported AI_PROVIDER "${env.ai.provider}"`)
  }
}

/**
 * Get the configured AI provider.
 */
export function getAIProvider(): AIProvider {
  const provider =
    providers[env.ai.provider]

  if (!provider) {
    throw new Error(
      `Unsupported AI provider: ${env.ai.provider}`
    )
  }

  return provider
}