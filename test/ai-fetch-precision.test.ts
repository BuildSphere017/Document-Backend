import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  extractQueryIntent,
  satisfiesQueryIntent,
  preferTitledSubjectMatches,
} from "../src/services/ai/intent.js"
import { clipToSentence, tidyStoredSummary } from "../src/utils/text.js"
import type { DocumentCandidate } from "../src/services/ai/shared.js"

function doc(title: string, fileName: string, text = "", summary = ""): DocumentCandidate {
  return {
    id: title,
    title,
    fileName,
    keyword: null,
    fileType: "PDF",
    description: null,
    summary,
    extractedText: text,
    score: 200,
    matchedTerms: [],
    phraseMatches: [],
  }
}

describe("TDS requests", () => {
  const query = "give me tds of mak premix"
  const intent = extractQueryIntent(query)

  const premix = doc("MAK_PREMIX_TDS", "MAK_PREMIX_TDS.pdf", "instant cold mix")
  const superior = doc("MAK_PREMIX_SUPERIOR_TDS", "MAK_PREMIX_SUPERIOR_TDS.pdf")
  const emulsion = doc(
    "MAK_EMULSION_TDS",
    "MAK_EMULSION_TDS.pdf",
    "used for premixes, slurry seals and premix carpet",
    "MAK EMULSION for premixes"
  )
  const antiStrip = doc(
    "MAK_ANTI_STRIPPING_COMPOUND_TDS",
    "MAK_ANTI_STRIPPING_COMPOUND_TDS.pdf",
    "added to premix plants"
  )

  test("tds is a document type, not part of the subject", () => {
    assert.deepEqual(intent.documentTypeTerms, ["tds"])
    assert.deepEqual(intent.subjectTerms, ["mak", "premix"])
  })

  test("only the requested product's TDSs remain", () => {
    const kept = preferTitledSubjectMatches(
      [premix, superior, emulsion, antiStrip].filter((d) =>
        satisfiesQueryIntent(d, intent, query)
      ),
      intent
    )
    assert.deepEqual(kept.map((d) => d.title), ["MAK_PREMIX_TDS", "MAK_PREMIX_SUPERIOR_TDS"])
  })

  test("a body word must match whole words (premix ≠ premixes)", () => {
    const onlyPlural = doc("MAK_EMULSION_TDS", "e.pdf", "for premixes only")
    assert.equal(satisfiesQueryIntent(onlyPlural, intent, query), false)
  })

  test("generic-titled documents are kept", () => {
    const labReport = doc("Report 1123", "1123.pdf", "tds for mak premix batch")
    const kept = preferTitledSubjectMatches([premix, labReport], intent)
    assert.equal(kept.length, 2)
  })

  test("no change when nothing has the subject in its name", () => {
    const kept = preferTitledSubjectMatches([emulsion, antiStrip], intent)
    assert.equal(kept.length, 2)
  })

  test("queries without a document type are unchanged", () => {
    const poIntent = extractQueryIntent("give me po of firstchoice")
    const docs = [
      doc("FIRSTCHOICE PO", "POFCSC-0067.pdf"),
      doc("FIRSTCHOICE SPECIALITY CHEMICALS", "PO-FCSC-0008.pdf"),
    ]
    assert.equal(preferTitledSubjectMatches(docs, poIntent).length, 2)
  })
})

describe("summary clipping", () => {
  test("short text is unchanged", () => {
    assert.equal(clipToSentence("  Hello world.  ", 100), "Hello world.")
  })

  test("cuts at the last full sentence, not inside a decimal", () => {
    const text = "Rate is INR 156.00 per Kg. Total is INR 36,816.00 with tax. Delivery is ex-works and"
    assert.equal(clipToSentence(text, 70), "Rate is INR 156.00 per Kg. Total is INR 36,816.00 with tax.")
  })

  test("falls back to a word boundary with an ellipsis", () => {
    const text = "word ".repeat(50)
    const clipped = clipToSentence(text, 40)
    assert.ok(clipped.endsWith("…"))
    assert.ok(clipped.length <= 41)
    assert.ok(!clipped.includes("wor…"))
  })

  test("tidyStoredSummary trims an old summary cut mid-line", () => {
    const body = "A".repeat(1150)
    const stored = `${body}. Do not mix with any solvents.\n- Standard`
    assert.equal(tidyStoredSummary(stored), `${body}. Do not mix with any solvents.`)
  })

  test("tidyStoredSummary leaves short or complete summaries alone", () => {
    assert.equal(tidyStoredSummary("Short summary\n- Packaging: 25 kg"), "Short summary\n- Packaging: 25 kg")
    const complete = `${"B".repeat(1190)} ends.`
    assert.equal(tidyStoredSummary(complete), complete)
    assert.equal(tidyStoredSummary(null), "")
  })
})
