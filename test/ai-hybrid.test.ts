import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  rrfFuse,
  RRF_K,
  supportFromRow,
  buildTsQuery,
  fuzzyWords,
  fieldMatchTerms,
  formatKeyDetails,
} from "../src/services/ai/hybrid.js"
import { parseRerankScores, applyRerank, rerankEnabled } from "../src/services/ai/rerank.js"
import { looksLikeFollowUp, cleanRewrite, recentHistory } from "../src/services/ai/followup.js"
import type { ChunkHit } from "../src/services/ai/shared.js"

function hit(id: string, doc = `doc-${id}`, distance = 0.5): ChunkHit {
  return {
    chunkId: id,
    documentId: doc,
    content: `content ${id}`,
    page: null,
    distance,
    title: `Title ${id}`,
    fileName: `${id}.pdf`,
    fileType: "PDF",
    categoryId: null,
  }
}

describe("rrfFuse", () => {
  test("a chunk found by several retrievers outranks single-list hits", () => {
    const fused = rrfFuse([
      { name: "semantic", hits: [hit("a"), hit("b"), hit("c")] },
      { name: "fulltext", hits: [hit("c"), hit("d")] },
    ])
    assert.equal(fused[0].chunkId, "c")
    assert.deepEqual(fused[0].sources, ["semantic", "fulltext"])
    assert.ok(Math.abs(fused[0].fusedScore - (1 / (RRF_K + 3) + 1 / (RRF_K + 1))) < 1e-12)
  })

  test("rank order is preserved within a single list", () => {
    const fused = rrfFuse([{ name: "semantic", hits: [hit("a"), hit("b"), hit("c")] }])
    assert.deepEqual(
      fused.map((h) => h.chunkId),
      ["a", "b", "c"]
    )
  })

  test("duplicates inside one list count once, keeping the best rank", () => {
    const fused = rrfFuse([{ name: "keyword", hits: [hit("a"), hit("a"), hit("b")] }])
    assert.equal(fused.length, 2)
    assert.equal(fused[0].fusedScore, 1 / (RRF_K + 1))
  })

  test("keeps the smallest distance across lists", () => {
    const fused = rrfFuse([
      { name: "fulltext", hits: [hit("a", "d", 0.5)] },
      { name: "semantic", hits: [hit("a", "d", 0.21)] },
    ])
    assert.equal(fused[0].distance, 0.21)
  })

  test("empty lists produce no hits", () => {
    assert.deepEqual(rrfFuse([{ name: "x", hits: [] }]), [])
  })
})

describe("hybrid feature detection", () => {
  test("reads the detection row", () => {
    assert.deepEqual(supportFromRow({ fts: true, trgm: false, fields: true }), {
      fullText: true,
      trigram: false,
      fields: true,
    })
  })

  test("missing row or non-boolean values mean 'not available'", () => {
    assert.deepEqual(supportFromRow(undefined), { fullText: false, trigram: false, fields: false })
    assert.deepEqual(supportFromRow({ fts: "t", trgm: 1 }), { fullText: false, trigram: false, fields: false })
  })
})

describe("query builders", () => {
  test("buildTsQuery ORs prefix terms and drops stopwords", () => {
    const q = buildTsQuery("What is the drying time of bitupoxy?")
    assert.ok(q)
    assert.match(q!, /bitupoxy:\*/)
    assert.match(q!, /drying:\*/)
    assert.ok(!/\bthe\b/.test(q!))
    assert.ok(q!.includes(" | "))
  })

  test("buildTsQuery can AND terms", () => {
    assert.equal(buildTsQuery("bitupoxy drying", 12, "&"), "bitupoxy:* & drying:*")
  })

  test("buildTsQuery strips characters that would break to_tsquery", () => {
    const q = buildTsQuery("epocoat's (pot) life! & | :*")
    assert.ok(q)
    assert.ok(!/[()!'&]/.test(q!.replace(/ \| /g, "")))
  })

  test("buildTsQuery returns null when nothing meaningful is left", () => {
    assert.equal(buildTsQuery("what is the"), null)
  })

  test("fuzzyWords keeps only words of 4+ characters", () => {
    assert.deepEqual(fuzzyWords("mak bitupoxi tds"), ["bitupoxi"])
  })

  test("fieldMatchTerms keeps numbers (PO / invoice ids) and long words", () => {
    const terms = fieldMatchTerms("PO 4500123 from L&T for bitumen primer")
    assert.ok(terms.includes("4500123"))
    assert.ok(terms.includes("bitumen"))
    assert.ok(!terms.includes("po"))
  })
})

describe("formatKeyDetails", () => {
  test("formats the known fields", () => {
    const line = formatKeyDetails({
      docKind: "PO",
      partyName: "Larsen & Toubro",
      referenceNumber: "4500123",
      documentDate: "2026-11-30",
      amount: 125000,
      currency: "INR",
      productNames: ["MAK Bitumen Primer", "", 5],
    })
    assert.equal(
      line,
      "Type: PO; Party: Larsen & Toubro; Ref: 4500123; Date: 2026-11-30; Amount: INR 1,25,000; Products: MAK Bitumen Primer"
    )
  })

  test("empty when nothing was extracted", () => {
    assert.equal(formatKeyDetails({}), "")
    assert.equal(formatKeyDetails(undefined), "")
    assert.equal(formatKeyDetails({ amount: null, productNames: null }), "")
  })
})

describe("rerank helpers", () => {
  test("parses the object format", () => {
    assert.deepEqual(parseRerankScores('{"scores":[{"i":2,"s":9},{"i":1,"s":4}]}', 3), [4, 9, -1])
  })

  test("parses a bare array of numbers and clamps to 0..10", () => {
    assert.deepEqual(parseRerankScores("[12, -3, 5]", 3), [10, 0, 5])
  })

  test("ignores out-of-range indexes and junk", () => {
    assert.deepEqual(parseRerankScores('{"scores":[{"i":9,"s":7},{"i":1,"s":"x"}]}', 2), [-1, -1])
    assert.deepEqual(parseRerankScores("not json", 2), [-1, -1])
  })

  test("orders by score, drops weak passages, keeps ties in original order", () => {
    const items = ["a", "b", "c", "d", "e"]
    assert.deepEqual(applyRerank(items, [2, 8, 8, 5, 9], 10), ["e", "b", "c", "d"])
  })

  test("keeps the best few even when all scores are weak", () => {
    assert.deepEqual(applyRerank(["a", "b", "c", "d"], [1, 0, 2, 1], 10), ["c", "a", "d"])
  })

  test("no scores at all keeps the original order", () => {
    assert.deepEqual(applyRerank(["a", "b", "c"], [-1, -1, -1], 2), ["a", "b"])
  })

  test("AI_RERANK=false disables reranking", () => {
    const previous = process.env.AI_RERANK
    process.env.AI_RERANK = "false"
    assert.equal(rerankEnabled(), false)
    process.env.AI_RERANK = "true"
    assert.equal(rerankEnabled(), true)
    if (previous === undefined) delete process.env.AI_RERANK
    else process.env.AI_RERANK = previous
  })
})

describe("follow-up detection", () => {
  const history = [
    { role: "user" as const, content: "What is the drying time of MAK BITUPOXY?" },
    { role: "assistant" as const, content: "Touch dry in 4 hours [1]." },
  ]

  test("never a follow-up without a previous question", () => {
    assert.equal(looksLikeFollowUp("and its shelf life?", []), false)
    assert.equal(looksLikeFollowUp("and its shelf life?", undefined), false)
  })

  test("detects references and continuations", () => {
    assert.equal(looksLikeFollowUp("and what is its shelf life?", history), true)
    assert.equal(looksLikeFollowUp("What about the coverage of this product?", history), true)
    assert.equal(looksLikeFollowUp("iska price kya hai", history), true)
    assert.equal(looksLikeFollowUp("इसका रंग क्या है", history), true)
    assert.equal(looksLikeFollowUp("shelf life?", history), true)
  })

  test("standalone questions are left alone", () => {
    assert.equal(
      looksLikeFollowUp("Show me the Larsen and Toubro purchase order for bitumen primer", history),
      false
    )
  })

  test("recentHistory keeps the last 6 non-empty messages, capped", () => {
    const long = Array.from({ length: 9 }, (_, i) => ({
      role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
      content: `m${i} ${"x".repeat(2000)}`,
    }))
    const recent = recentHistory([...long, { role: "user", content: "   " }])
    assert.equal(recent.length, 6)
    assert.ok(recent[0].content.startsWith("m3"))
    assert.equal(recent[5].content.length, 1000)
  })

  test("cleanRewrite strips labels / quotes and rejects unusable output", () => {
    assert.equal(cleanRewrite('Query: "MAK BITUPOXY shelf life"\n', "and its shelf life?"), "MAK BITUPOXY shelf life")
    assert.equal(cleanRewrite("", "x"), null)
    assert.equal(cleanRewrite("and its shelf life?", "and its shelf life?"), null)
    assert.equal(cleanRewrite("x".repeat(400), "q"), null)
  })
})
