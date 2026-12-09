import { test } from "node:test"
import assert from "node:assert/strict"
import { sanitizeText } from "../src/ai/pipeline.js"

test("sanitizeText removes NUL and control characters Postgres rejects", () => {
  assert.equal(sanitizeText("PO\u0000 No # 00805\u0007 total"), "PO No # 00805  total")
  assert.equal(sanitizeText("line1\nline2\tcol"), "line1\nline2\tcol")
  assert.equal(sanitizeText("ok \uD800 text"), "ok  text")
  assert.equal(sanitizeText("  हिन्दी ₹1,25,000 😀  "), "हिन्दी ₹1,25,000 😀")
})
