/**
 * Retry policy shared by every AI provider call (ai.provider.ts, fields.ts).
 *
 * Pure helpers (classifier, Retry-After parsing, backoff) are unit tested;
 * `retryAsync` rethrows the last raw error so callers can sanitise it.
 */

/** HTTP statuses worth retrying: timeout, rate limit, transient server errors. */
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/** Node / axios network error codes that usually mean "try again". */
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
])

/** Never wait longer than this between attempts, whatever Retry-After says. */
export const MAX_RETRY_DELAY_MS = 30_000

const BASE_DELAY_MS = 1000

function statusOf(err: any): number | undefined {
  const status = err?.response?.status ?? err?.status
  return typeof status === "number" ? status : undefined
}

/** Is this error temporary (worth another attempt)? */
export function isRetryableError(err: any): boolean {
  if (!err) return false

  // Cancelled by the caller (client disconnect, shutdown): never retry.
  if (err?.code === "ERR_CANCELED" || err?.name === "CanceledError" || err?.name === "AbortError") {
    return false
  }

  const status = statusOf(err)
  if (status !== undefined) return RETRYABLE_STATUSES.has(status)

  const code = String(err?.code ?? err?.cause?.code ?? "")
  if (RETRYABLE_CODES.has(code)) return true

  return /socket hang up|network error|timeout/i.test(String(err?.message ?? ""))
}

/**
 * Parse a Retry-After header value (delta-seconds or an HTTP date) into
 * milliseconds, capped at MAX_RETRY_DELAY_MS. Null when absent/invalid.
 */
export function parseRetryAfter(
  value: unknown,
  now = Date.now(),
  maxMs = MAX_RETRY_DELAY_MS
): number | null {
  if (Array.isArray(value)) value = value[0]
  if (typeof value === "number") value = String(value)
  if (typeof value !== "string") return null

  const trimmed = value.trim()
  if (!trimmed) return null

  let ms: number

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    ms = Number(trimmed) * 1000
  } else {
    // An HTTP date always names a weekday / month ("-5" is not a date).
    if (!/[a-z]/i.test(trimmed)) return null
    const at = Date.parse(trimmed)
    if (Number.isNaN(at)) return null
    ms = at - now
  }

  if (!Number.isFinite(ms)) return null
  return Math.min(Math.max(0, Math.round(ms)), maxMs)
}

/** Retry-After of an axios-style error, if any. */
export function retryAfterFromError(err: any, now = Date.now()): number | null {
  const headers = err?.response?.headers
  if (!headers) return null

  const value =
    typeof headers.get === "function"
      ? headers.get("retry-after")
      : headers["retry-after"] ?? headers["Retry-After"]

  return parseRetryAfter(value, now)
}

/**
 * Exponential backoff with jitter for attempt `attempt` (0-based):
 * a random delay in [50%, 100%] of base * 2^attempt, capped.
 */
export function backoffDelay(
  attempt: number,
  baseMs = BASE_DELAY_MS,
  maxMs = MAX_RETRY_DELAY_MS,
  random: () => number = Math.random
): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)))
  return Math.round(exp * (0.5 + 0.5 * random()))
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    signal?.addEventListener("abort", done, { once: true })
  })
}

export interface RetryOptions {
  /** Total attempts, including the first. Default 3. */
  attempts?: number
  /** Log prefix, e.g. "[ai]". */
  label?: string
  /** Stop retrying (and stop waiting) once aborted. */
  signal?: AbortSignal
}

/**
 * Run `fn`, retrying temporary failures (see isRetryableError) with
 * exponential backoff + jitter, honouring Retry-After. Rethrows the last
 * raw error — callers sanitise it.
 */
export async function retryAsync<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3)
  const label = options.label ?? "[ai]"

  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (err: any) {
      const last = i + 1 >= attempts

      if (last || options.signal?.aborted || !isRetryableError(err)) {
        throw err
      }

      const waitMs = retryAfterFromError(err) ?? backoffDelay(i)

      console.warn(
        `${label} ${statusOf(err) ?? err?.code ?? "network error"} — retrying in ${waitMs}ms (attempt ${
          i + 1
        }/${attempts})`
      )

      await sleep(waitMs, options.signal)
      if (options.signal?.aborted) throw err
    }
  }
}
