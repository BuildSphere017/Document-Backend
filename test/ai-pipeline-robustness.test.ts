import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  isRetryableError,
  parseRetryAfter,
  retryAfterFromError,
  backoffDelay,
  retryAsync,
  MAX_RETRY_DELAY_MS,
} from "../src/ai/retry.js"
import { withTimeout, TimeoutError } from "../src/ai/timeout.js"
import { isThinkingConfigError } from "../src/ai/ai.provider.js"
import {
  hasUsefulText,
  ocrRenderScale,
  canvasSize,
  MIN_USEFUL_CHARS_PER_PAGE,
} from "../src/ai/extract.js"
import { embedAllInBatches } from "../src/ai/pipeline.js"
import { scoreKeywordDocument, escapeRegExp } from "../src/services/ai/keyword.js"
import { searchableDocumentSql } from "../src/services/ai/shared.js"
import { hnswEfSearch } from "../src/services/ai/retrieval.js"

describe("retry classifier", () => {
  test("retryable HTTP statuses", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      assert.equal(isRetryableError({ response: { status } }), true, String(status))
    }
  })

  test("permanent HTTP statuses are not retried", () => {
    for (const status of [400, 401, 403, 404, 422]) {
      assert.equal(isRetryableError({ response: { status } }), false, String(status))
    }
  })

  test("network errors without a status are retried", () => {
    for (const code of ["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "ENOTFOUND", "EAI_AGAIN"]) {
      assert.equal(isRetryableError({ code, message: "x" }), true, code)
    }
    assert.equal(isRetryableError(new Error("socket hang up")), true)
    assert.equal(isRetryableError({ cause: { code: "ECONNRESET" } }), true)
  })

  test("cancellation and unknown errors are not retried", () => {
    assert.equal(isRetryableError({ code: "ERR_CANCELED", message: "canceled" }), false)
    assert.equal(isRetryableError(new Error("Gemini returned an empty response")), false)
    assert.equal(isRetryableError(undefined), false)
  })
})

describe("Retry-After parsing", () => {
  const now = Date.parse("2026-01-01T00:00:00Z")

  test("delta seconds", () => {
    assert.equal(parseRetryAfter("5", now), 5000)
    assert.equal(parseRetryAfter(" 0 ", now), 0)
    assert.equal(parseRetryAfter(2, now), 2000)
    assert.equal(parseRetryAfter(["3"], now), 3000)
  })

  test("HTTP date", () => {
    assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", now), 10_000)
    // In the past → retry now.
    assert.equal(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", now), 0)
  })

  test("capped at 30 s", () => {
    assert.equal(parseRetryAfter("3600", now), MAX_RETRY_DELAY_MS)
    assert.equal(parseRetryAfter("Fri, 02 Jan 2026 00:00:00 GMT", now), MAX_RETRY_DELAY_MS)
  })

  test("invalid / missing values", () => {
    assert.equal(parseRetryAfter(undefined, now), null)
    assert.equal(parseRetryAfter("", now), null)
    assert.equal(parseRetryAfter("soon", now), null)
    assert.equal(parseRetryAfter("-5", now), null)
  })

  test("read from an axios-style error", () => {
    assert.equal(retryAfterFromError({ response: { headers: { "retry-after": "7" } } }, now), 7000)
    assert.equal(
      retryAfterFromError({ response: { headers: { get: (k: string) => (k === "retry-after" ? "1" : null) } } }, now),
      1000
    )
    assert.equal(retryAfterFromError({ response: {} }, now), null)
  })
})

describe("backoff", () => {
  test("exponential with jitter in [50%, 100%]", () => {
    assert.equal(backoffDelay(0, 1000, 30_000, () => 0), 500)
    assert.equal(backoffDelay(0, 1000, 30_000, () => 1), 1000)
    assert.equal(backoffDelay(2, 1000, 30_000, () => 1), 4000)
    assert.equal(backoffDelay(20, 1000, 30_000, () => 1), 30_000)
  })
})

describe("retryAsync", () => {
  const transient = () =>
    Object.assign(new Error("busy"), { response: { status: 503, headers: { "retry-after": "0" } } })

  test("retries transient errors then succeeds", async () => {
    let calls = 0
    const result = await retryAsync(async () => {
      calls++
      if (calls < 3) throw transient()
      return "ok"
    })
    assert.equal(result, "ok")
    assert.equal(calls, 3)
  })

  test("gives up after the attempt limit", async () => {
    let calls = 0
    await assert.rejects(
      retryAsync(
        async () => {
          calls++
          throw transient()
        },
        { attempts: 2 }
      ),
      /busy/
    )
    assert.equal(calls, 2)
  })

  test("does not retry permanent errors", async () => {
    let calls = 0
    await assert.rejects(
      retryAsync(async () => {
        calls++
        throw Object.assign(new Error("bad request"), { response: { status: 400 } })
      }),
      /bad request/
    )
    assert.equal(calls, 1)
  })
})

describe("thinking-config 400 detection", () => {
  test("only a 400 that mentions thinking flips the flag", () => {
    assert.equal(
      isThinkingConfigError({
        response: { status: 400, data: { error: { message: "Thinking budget is not supported" } } },
      }),
      true
    )
    assert.equal(
      isThinkingConfigError({
        response: { status: 400, data: { error: { message: "Request contains an invalid argument." } } },
      }),
      false
    )
    assert.equal(
      isThinkingConfigError({ response: { status: 500, data: "thinking" } }),
      false
    )
  })
})

describe("scanned PDF detection", () => {
  const page = (n: number) => "Lorem ipsum dolor sit amet consectetur ".repeat(n)

  test("absolute minimum still applies", () => {
    assert.equal(hasUsefulText("short"), false)
    assert.equal(hasUsefulText(page(10)), true)
  })

  test("too little text per page → treat as scanned", () => {
    // ~330 letters in total: fine for 1 page, too little for a 10-page PDF.
    const text = page(10)
    assert.equal(hasUsefulText(text, 1), true)
    assert.equal(hasUsefulText(text, 10), false)
  })

  test("enough text per page → text PDF", () => {
    const perPage = Math.ceil(MIN_USEFUL_CHARS_PER_PAGE / 30) + 1
    assert.equal(hasUsefulText(page(perPage * 5), 5), true)
  })
})

describe("OCR render size", () => {
  test("normal page keeps scale 2", () => {
    assert.equal(ocrRenderScale(612, 792), 2)
  })

  test("huge page is scaled down to at most 3000 px", () => {
    const scale = ocrRenderScale(2384, 3370)
    assert.ok(scale < 1)
    assert.ok(2384 * scale <= 3000 && 3370 * scale <= 3000)
  })

  test("invalid sizes fall back to a positive scale", () => {
    assert.equal(ocrRenderScale(0, 0), 2)
    assert.equal(ocrRenderScale(Number.NaN, 800), 2)
  })

  test("canvas size is clamped to [1, 3000]", () => {
    assert.equal(canvasSize(0.2), 1)
    assert.equal(canvasSize(1224.3), 1225)
    assert.equal(canvasSize(3000.4), 3000)
    assert.equal(canvasSize(Number.NaN), 1)
  })
})

describe("embedding batches", () => {
  const vec = (text: string) => [text.length, 1]

  test("keeps batch content and order, limited parallelism", async () => {
    const inputs = Array.from({ length: 7 }, (_, i) => `chunk-${i}`)
    const seen: string[][] = []
    let inFlight = 0
    let maxInFlight = 0

    const result = await embedAllInBatches(
      inputs,
      async (texts) => {
        seen.push(texts)
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 5))
        inFlight--
        return texts.map(vec)
      },
      { batchSize: 3, concurrency: 2, retryDelayMs: 0 }
    )

    assert.equal(result.failed, 0)
    assert.deepEqual(result.embeddings, inputs.map(vec))
    assert.deepEqual(
      [...seen].sort((a, b) => a[0].localeCompare(b[0])),
      [inputs.slice(0, 3), inputs.slice(3, 6), inputs.slice(6)]
    )
    assert.ok(maxInFlight <= 2)
  })

  test("retries a failed batch", async () => {
    let calls = 0
    const result = await embedAllInBatches(
      ["a", "b"],
      async (texts) => {
        calls++
        if (calls === 1) throw new Error("temporary")
        return texts.map(vec)
      },
      { batchSize: 2, attempts: 3, retryDelayMs: 0 }
    )
    assert.equal(result.failed, 0)
    assert.equal(calls, 2)
  })

  test("reports chunks that still failed (incl. missing vectors)", async () => {
    const result = await embedAllInBatches(
      ["a", "b", "c", "d"],
      async (texts) => {
        if (texts[0] === "a") throw new Error("down")
        return texts.map((t) => (t === "d" ? [] : vec(t)))
      },
      { batchSize: 2, attempts: 2, retryDelayMs: 0 }
    )
    assert.equal(result.failed, 4)
    assert.ok(["down", "embedding response was missing vectors"].includes(result.lastError ?? ""))
    assert.deepEqual(result.embeddings, [null, null, null, null])
  })
})

describe("keyword scoring", () => {
  const doc = (over: Record<string, string | null> = {}) => ({
    title: "MAK PREMIX TDS",
    fileName: "mak_premix_tds.pdf",
    keyword: null,
    description: null,
    summary: null,
    extractedText: "",
    ...over,
  })

  test("escapeRegExp escapes every special character", () => {
    const special = ".*+?^${}()|[]\\"
    assert.equal(new RegExp(`^${escapeRegExp(special)}$`).test(special), true)
    assert.equal(escapeRegExp("a.b"), "a\\.b")
  })

  test("identity phrase in the title scores highest", () => {
    const named = scoreKeywordDocument(doc(), ["mak", "premix"], ["mak premix"])
    const mention = scoreKeywordDocument(
      doc({ title: "Other report", fileName: "other.pdf", extractedText: "uses mak premix" }),
      ["mak", "premix"],
      ["mak premix"]
    )
    assert.ok(named.score > mention.score)
    assert.ok(named.score >= 150)
  })

  test("words found only beyond the loaded text prefix still count", () => {
    const withoutFull = scoreKeywordDocument(doc({ title: "x", fileName: "y" }), ["bitumen"], [])
    const withFull = scoreKeywordDocument(doc({ title: "x", fileName: "y" }), ["bitumen"], [], new Set(["bitumen"]))
    assert.equal(withoutFull.score, 0)
    assert.equal(withFull.score, 10)
    assert.deepEqual(withFull.matchedTerms, ["bitumen"])
  })
})

describe("searchable documents / vector settings", () => {
  test("searchable SQL keeps READY or documents that still have chunks", () => {
    const sql = searchableDocumentSql("d")
    assert.match(sql, /d\.status = 'READY'/)
    assert.match(sql, /EXISTS \(SELECT 1 FROM "DocumentChunk" sc WHERE sc\."documentId" = d\.id\)/)
  })

  test("AI_HNSW_EF_SEARCH parsing", () => {
    const old = process.env.AI_HNSW_EF_SEARCH
    try {
      delete process.env.AI_HNSW_EF_SEARCH
      assert.equal(hnswEfSearch(), 200)
      process.env.AI_HNSW_EF_SEARCH = "80"
      assert.equal(hnswEfSearch(), 80)
      process.env.AI_HNSW_EF_SEARCH = "5000"
      assert.equal(hnswEfSearch(), 1000)
      process.env.AI_HNSW_EF_SEARCH = "0"
      assert.equal(hnswEfSearch(), 0)
      process.env.AI_HNSW_EF_SEARCH = "abc; DROP TABLE x"
      assert.equal(hnswEfSearch(), 0)
    } finally {
      if (old === undefined) delete process.env.AI_HNSW_EF_SEARCH
      else process.env.AI_HNSW_EF_SEARCH = old
    }
  })
})

describe("withTimeout", () => {
  test("rejects with TimeoutError and runs onTimeout", async () => {
    let killed = false
    await assert.rejects(
      withTimeout(new Promise(() => {}), 10, "too slow", () => {
        killed = true
      }),
      (err: unknown) => err instanceof TimeoutError && /too slow/.test((err as Error).message)
    )
    assert.equal(killed, true)
  })

  test("passes through results in time", async () => {
    assert.equal(await withTimeout(Promise.resolve(5), 1000, "x"), 5)
  })
})
