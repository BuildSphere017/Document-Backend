import { test } from "node:test"
import assert from "node:assert/strict"
import {
  applyTitleBoost,
  nameWords,
  titleBoost,
  TITLE_MATCH_BOOST,
  type FusedHit,
} from "../src/services/ai/hybrid.js"

const hit = (documentId: string, fusedScore: number): FusedHit =>
  ({ chunkId: `c-${documentId}`, documentId, title: documentId, fusedScore, sources: ["semantic"], distance: 0.3 }) as unknown as FusedHit

test("nameWords drops document-kind words and keeps names", () => {
  assert.deepEqual(nameWords("Show me the Larsen Toubro PO"), ["larsen", "toubro"])
  assert.deepEqual(nameWords("HPGCL approval chahiye"), ["hpgcl"])
  assert.deepEqual(nameWords("BANSAL PIPE STORE bill"), ["bansal", "pipe", "store"])
})

test("titleBoost ignores weak coverage and rewards full coverage most", () => {
  assert.equal(titleBoost(0.4), 0)
  assert.ok(titleBoost(0.5) > 0)
  assert.equal(titleBoost(1), TITLE_MATCH_BOOST)
  assert.ok(titleBoost(1) > titleBoost(0.67))
})

test("applyTitleBoost lifts the named document above many generic matches", () => {
  const hits = [hit("adani-1", 0.06), hit("adani-2", 0.05), hit("lnt", 0.016)]
  const out = applyTitleBoost(hits, [{ documentId: "lnt", coverage: 1 }])
  assert.equal(out[0].documentId, "lnt")
  assert.ok(out[0].sources.includes("title"))
})

test("applyTitleBoost leaves order unchanged without matches", () => {
  const hits = [hit("a", 0.05), hit("b", 0.04)]
  assert.deepEqual(applyTitleBoost(hits, []).map((h) => h.documentId), ["a", "b"])
})
