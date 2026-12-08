import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  isFetchRequest,
  normalizeText,
  specificWords,
  queryPhrases,
  extractRelationshipRequest,
  extractQueryIntent,
} from "../src/services/ai/intent.js"
import {
  dedupeByDoc,
  dedupeChunks,
  isStrongDocumentMatch,
} from "../src/services/ai/ranking.js"
import { logSnippet, toVectorLiteral } from "../src/services/ai/shared.js"
import type { ChunkHit, DocumentCandidate } from "../src/services/ai/shared.js"

describe("text helpers", () => {
  test("normalizeText lowercases and strips punctuation", () => {
    assert.equal(normalizeText("  MAK_Bitupoxy-TDS (v2).pdf "), "mak bitupoxy tds v2 pdf")
    assert.equal(normalizeText(null), "")
  })

  test("normalizeText keeps Hindi/Devanagari letters", () => {
    assert.equal(normalizeText("बिटुमेन रिपोर्ट!"), "बिटुमेन रिपोर्ट")
  })

  test("specificWords drops request words but keeps document words", () => {
    const words = specificWords("give me test report of mak premix")
    assert.ok(!words.includes("give"))
    assert.ok(words.includes("test"))
    assert.ok(words.includes("report"))
    assert.ok(words.includes("premix"))
  })

  test("queryPhrases builds adjacent-word phrases", () => {
    const phrases = queryPhrases("give me test report of mak premix")
    assert.ok(phrases.includes("mak premix"), phrases.join(" | "))
  })

  test("logSnippet collapses whitespace and truncates", () => {
    assert.equal(logSnippet("process   status\nreport"), "process status report")
    assert.equal(logSnippet("x".repeat(100), 10), `${"x".repeat(10)}…`)
  })

  test("toVectorLiteral formats pgvector literals", () => {
    assert.equal(toVectorLiteral([0.1, -2, 3]), "[0.1,-2,3]")
  })
})

describe("isFetchRequest", () => {
  test("plain questions are answered, not fetched", () => {
    assert.equal(isFetchRequest("what is the curing time of epocoat?"), false)
    assert.equal(isFetchRequest("how do I apply polykote"), false)
  })

  test("asking which documents exist is a fetch", () => {
    assert.equal(isFetchRequest("which documents mention bitumen"), true)
  })

  test("asking for a document/file is a fetch", () => {
    assert.equal(isFetchRequest("send me the TDS certificate for bitupoxy"), true)
  })
})

describe("query intent", () => {
  test("extracts a 'tested by' relationship", () => {
    assert.deepEqual(extractRelationshipRequest("premix test report tested by CRRI lab"), {
      relation: "tested-by",
      entity: "crri lab",
    })
    assert.equal(extractRelationshipRequest("premix test report"), null)
  })

  test("splits document-type terms from subject terms", () => {
    const intent = extractQueryIntent("premix test report tested by CRRI")
    assert.ok(intent.documentTypeTerms.includes("test"))
    assert.ok(intent.documentTypeTerms.includes("report"))
    assert.ok(intent.subjectTerms.includes("premix"))
    assert.ok(intent.subjectTerms.includes("crri"))
    assert.equal(intent.relationshipRequest?.relation, "tested-by")
  })
})

describe("ranking helpers", () => {
  const hit = (chunkId: string, documentId: string): ChunkHit =>
    ({ chunkId, documentId, content: "", title: documentId }) as unknown as ChunkHit

  test("dedupeByDoc keeps the first hit per document, in order", () => {
    const out = dedupeByDoc([hit("c1", "d1"), hit("c2", "d1"), hit("c3", "d2")])
    assert.deepEqual(out.map((h) => h.chunkId), ["c1", "c3"])
  })

  test("dedupeChunks removes repeated chunk IDs", () => {
    const out = dedupeChunks([hit("c1", "d1"), hit("c1", "d1"), hit("c2", "d1")])
    assert.deepEqual(out.map((h) => h.chunkId), ["c1", "c2"])
  })

  const candidate = (over: Partial<DocumentCandidate>): DocumentCandidate =>
    ({
      documentId: "d",
      title: "",
      fileName: "",
      keyword: "",
      summary: "",
      extractedText: "",
      score: 0,
      matchedTerms: [],
      phraseMatches: [],
      ...over,
    }) as unknown as DocumentCandidate

  test("a phrase in the title is a strong match", () => {
    assert.equal(
      isStrongDocumentMatch(candidate({ title: "MAK Premix Test Report", phraseMatches: ["mak premix"] })),
      true,
    )
  })

  test("a single weak term is not a strong match", () => {
    assert.equal(
      isStrongDocumentMatch(candidate({ title: "Invoice", matchedTerms: ["premix"], score: 40 })),
      false,
    )
  })
})
