import { test } from "node:test"
import assert from "node:assert/strict"
import {
  dropWeakResults,
  makeAIResults,
  matchReasons,
  relevanceTier,
} from "../src/services/ai/ranking.js"

const hit = (documentId: string, fusedScore: number, sources: string[]) =>
  ({ chunkId: `c-${documentId}`, documentId, title: documentId, fileName: `${documentId}.pdf`, fileType: "pdf", content: "text", distance: 0.3, fusedScore, sources }) as any

test("matchReasons maps retrievers to readable reasons, strongest first", () => {
  assert.deepEqual(matchReasons(["semantic", "keyword", "fulltext", "title", "fuzzy"]), ["name", "text", "meaning"])
  assert.deepEqual(matchReasons(["fields"]), ["details"])
  assert.deepEqual(matchReasons([]), [])
})

test("relevanceTier labels strength relative to the best result", () => {
  assert.equal(relevanceTier(1), "best")
  assert.equal(relevanceTier(0.6), "strong")
  assert.equal(relevanceTier(0.2), "related")
})

test("makeAIResults: best result is 100%, order kept, reasons per document", () => {
  const results = makeAIResults(
    [hit("premix", 0.1, ["semantic", "fulltext", "title"]), hit("superior", 0.06, ["keyword"])],
    [],
    [],
    10
  )
  assert.equal(results[0].documentId, "premix")
  assert.equal(results[0].confidence, 1)
  assert.equal(results[0].relevance, "best")
  assert.deepEqual(results[0].reasons, ["name", "text", "meaning"])
  assert.equal(results[1].relevance, "strong")
  assert.deepEqual(results[1].reasons, ["text"])
})

test("weak matches are hidden but at least 3 results remain", () => {
  const rows = [1, 0.9, 0.1, 0.05, 0.5].map((confidence) => ({ confidence }))
  assert.deepEqual(dropWeakResults(rows).map((r) => r.confidence), [1, 0.9, 0.1, 0.5])
})

import { focusedSnippet } from "../src/services/ai/rerank.js"

test("focusedSnippet finds the asked-for line deep in a passage (MAK Premix shelf life)", () => {
  const content =
    "TECHNICAL DATA SHEET MAK PREMIX Instant Cold-Mix Road Repair Compound DESCRIPTION " +
    "x".repeat(600) +
    " Skid resistance (BPT) dry / wet 90 / 70 (min) SHELF LIFE 12 months from the date of manufacture. PACKAGING Pack Sizes 25 kg pack."
  const snippet = focusedSnippet(content, "what is shelf life of mak premix", "MAK_PREMIX_TDS", 400)
  assert.ok(snippet.includes("SHELF LIFE 12 months"), snippet)
  assert.ok(snippet.length <= 402)
})

test("focusedSnippet falls back to the start when no question word is present", () => {
  const content = "abc ".repeat(200)
  // Start of the passage, with "…" marking that it was cut.
  assert.equal(focusedSnippet(content, "zzz", "", 50), `${content.slice(0, 50)}…`)
})
