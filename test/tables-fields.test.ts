import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  groupItemsIntoRows,
  rowToPipeLine,
  rowsToText,
  htmlTableToPipeRows,
  htmlToTextWithTables,
  sheetRowsToText,
  isTableLine,
  type PositionedText,
} from "../src/ai/tables.js"
import {
  parseAmount,
  parseDocDate,
  normalizeDocKind,
  detectCurrency,
  normalizeFields,
  hasAnyField,
  parseJsonLoose,
  chunkContextPrefix,
} from "../src/ai/fields.js"
import { chunkText } from "../src/ai/extract.js"

const item = (str: string, x: number, y: number, width = str.length * 5): PositionedText => ({
  str,
  x,
  y,
  width,
  height: 10,
})

describe("groupItemsIntoRows", () => {
  test("groups by baseline (with tolerance) and orders top-to-bottom, left-to-right", () => {
    const rows = groupItemsIntoRows([
      item("Qty", 200, 700),
      item("Item", 50, 701), // same row, 1pt off
      item("10", 200, 680),
      item("Bitumen", 50, 680),
    ])

    assert.deepEqual(rows, [
      ["Item", "Qty"],
      ["Bitumen", "10"],
    ])
  })

  test("small gaps join words in one cell, large gaps start a new cell", () => {
    // "MAK" ends at 65; "Epoxy" starts at 68 (gap 3) → same cell.
    // "450" starts at 300 → new cell.
    const rows = groupItemsIntoRows([
      item("MAK", 50, 500, 15),
      item("Epoxy", 68, 500, 25),
      item("450", 300, 500, 15),
    ])

    assert.deepEqual(rows, [["MAK Epoxy", "450"]])
  })

  test("ignores empty items and returns [] for no input", () => {
    assert.deepEqual(groupItemsIntoRows([]), [])
    assert.deepEqual(groupItemsIntoRows([item("  ", 0, 0)]), [])
  })
})

describe("pipe conversion", () => {
  test("rowToPipeLine drops empty cells and escapes pipes", () => {
    assert.equal(rowToPipeLine(["A", " ", "B|C", "  d  "]), "A | B/C | d")
  })

  test("rowsToText marks 3+ consecutive multi-cell rows as a table", () => {
    const { text, hasTable } = rowsToText([
      ["Purchase Order"],
      ["Item", "Qty", "Rate"],
      ["Bitumen VG30", "10", "45000"],
      ["Emulsion", "5", "38000"],
      ["Thank you"],
    ])

    assert.equal(hasTable, true)
    assert.equal(
      text,
      [
        "Purchase Order",
        "Item | Qty | Rate",
        "Bitumen VG30 | 10 | 45000",
        "Emulsion | 5 | 38000",
        "Thank you",
      ].join("\n"),
    )
  })

  test("rowsToText does not treat two short two-cell rows as a table", () => {
    const { text, hasTable } = rowsToText([
      ["Date:", "12/03/2026"],
      ["Ref:", "PO-77"],
    ])

    assert.equal(hasTable, false)
    assert.equal(text, "Date: 12/03/2026\nRef: PO-77")
  })

  test("htmlTableToPipeRows converts th/td rows and decodes entities", () => {
    const html =
      "<table><tr><th>Product</th><th>Rate &amp; Unit</th></tr>" +
      "<tr><td><p>MAK <b>Epoxy</b></p></td><td>450&nbsp;/ kg</td></tr></table>"

    assert.equal(htmlTableToPipeRows(html), "Product | Rate & Unit\nMAK Epoxy | 450 / kg")
  })

  test("htmlToTextWithTables keeps paragraphs and renders tables as rows", () => {
    const html =
      "<h1>Quotation</h1><p>Dear Sir,</p>" +
      "<table><tr><td>A</td><td>1</td></tr><tr><td>B</td><td>2</td></tr></table>" +
      "<p>Regards</p>"

    const text = htmlToTextWithTables(html)

    assert.match(text, /^Quotation\nDear Sir,/)
    assert.match(text, /A \| 1\nB \| 2/)
    assert.match(text, /Regards$/)
  })

  test("sheetRowsToText keeps header context on every data row", () => {
    const text = sheetRowsToText("Prices", [
      ["Price list 2026"],
      ["Product", "Rate", "Unit"],
      ["MAK Epoxy", 450, "kg"],
      ["", "", ""],
      ["Primer", "", "L"],
    ])

    assert.equal(
      text,
      [
        "Sheet: Prices",
        "Price list 2026",
        "Product | Rate | Unit",
        "Sheet: Prices | Product: MAK Epoxy | Rate: 450 | Unit: kg",
        "Sheet: Prices | Product: Primer | Unit: L",
      ].join("\n"),
    )
  })

  test("isTableLine detects pipe rows", () => {
    assert.equal(isTableLine("a | b"), true)
    assert.equal(isTableLine("plain text"), false)
  })
})

describe("chunkText with tables", () => {
  test("never splits a table row across chunks", () => {
    const rows = Array.from(
      { length: 60 },
      (_, i) => `Item ${i} description text | ${i * 10} | INR ${i * 1000}`,
    )
    const chunks = chunkText(rows.join("\n"), 400, 60)

    assert.ok(chunks.length > 1)

    for (const chunk of chunks) {
      for (const line of chunk.split("\n")) {
        assert.match(line, /^Item \d+ description text \| \d+ \| INR \d+$/, `broken row: "${line}"`)
      }
    }
  })
})

describe("key field normalisation", () => {
  test("parseAmount handles Indian formats, lakh/crore and currency symbols", () => {
    assert.equal(parseAmount("₹1,25,000.00"), 125000)
    assert.equal(parseAmount("Rs. 1.25 lakh"), 125000)
    assert.equal(parseAmount("2.5 crore"), 25000000)
    assert.equal(parseAmount("USD 1,200.50"), 1200.5)
    assert.equal(parseAmount("12k"), 12000)
    assert.equal(parseAmount(4500), 4500)
    assert.equal(parseAmount("no amount"), null)
    assert.equal(parseAmount(Number.NaN), null)
    assert.equal(parseAmount(-5), null)
  })

  test("parseDocDate reads ISO and day-first Indian dates", () => {
    assert.equal(parseDocDate("2026-03-15"), "2026-03-15")
    assert.equal(parseDocDate("15/03/2026"), "2026-03-15")
    assert.equal(parseDocDate("15-03-26"), "2026-03-15")
    assert.equal(parseDocDate("15.03.2026"), "2026-03-15")
    assert.equal(parseDocDate("15 Mar 2026"), "2026-03-15")
    assert.equal(parseDocDate("15th March, 2026"), "2026-03-15")
    assert.equal(parseDocDate("March 15, 2026"), "2026-03-15")
    assert.equal(parseDocDate("Sept 1 2026"), "2026-09-01")
  })

  test("parseDocDate rejects impossible or unknown dates", () => {
    assert.equal(parseDocDate("31/02/2026"), null)
    assert.equal(parseDocDate("13 Foo 2026"), null)
    assert.equal(parseDocDate(""), null)
    assert.equal(parseDocDate(null), null)
  })

  test("normalizeDocKind maps synonyms", () => {
    assert.equal(normalizeDocKind("PO"), "PO")
    assert.equal(normalizeDocKind("Purchase Order"), "PO")
    assert.equal(normalizeDocKind("tax invoice"), "INVOICE")
    assert.equal(normalizeDocKind("Technical Data Sheet"), "TDS")
    assert.equal(normalizeDocKind("approval letter"), "APPROVAL")
    assert.equal(normalizeDocKind("Quotation"), "QUOTATION")
    assert.equal(normalizeDocKind("brochure"), "OTHER")
    assert.equal(normalizeDocKind(""), null)
  })

  test("detectCurrency", () => {
    assert.equal(detectCurrency("₹ 500"), "INR")
    assert.equal(detectCurrency("Rs. 500"), "INR")
    assert.equal(detectCurrency("$20"), "USD")
    assert.equal(detectCurrency("inr"), "INR")
    assert.equal(detectCurrency("500"), null)
  })

  test("normalizeFields cleans model output", () => {
    const fields = normalizeFields({
      docKind: "purchase order",
      partyName: "  Larsen & Toubro   Limited ",
      poNumber: "LT/PO/2026/77",
      date: "12/03/2026",
      amount: "₹ 4,50,000",
      productNames: ["MAK Epoxy", "MAK Epoxy", "", "N/A", "Primer"],
      summary: "PO for epoxy coating.",
    })

    assert.deepEqual(fields, {
      docKind: "PO",
      partyName: "Larsen & Toubro Limited",
      referenceNumber: "LT/PO/2026/77",
      documentDate: "2026-03-12",
      amount: 450000,
      currency: "INR",
      productNames: ["MAK Epoxy", "Primer"],
      summary: "PO for epoxy coating.",
    })
    assert.equal(hasAnyField(fields), true)
  })

  test("normalizeFields treats placeholders as missing and never throws", () => {
    const fields = normalizeFields({ docKind: "OTHER", partyName: "N/A", amount: null, currency: "INR" })

    assert.equal(fields.partyName, null)
    assert.equal(fields.amount, null)
    assert.equal(fields.currency, null) // no amount → no currency
    assert.equal(hasAnyField(fields), false)
    assert.doesNotThrow(() => normalizeFields(null))
    assert.doesNotThrow(() => normalizeFields("garbage"))
  })

  test("parseJsonLoose handles fenced or wrapped JSON", () => {
    assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 })
    assert.deepEqual(parseJsonLoose('Here you go: {"a":2} thanks'), { a: 2 })
    assert.equal(parseJsonLoose("not json"), null)
  })

  test("chunkContextPrefix includes title, kind, party and reference", () => {
    const fields = normalizeFields({ docKind: "PO", partyName: "L&T", referenceNumber: "PO-1" })

    assert.equal(chunkContextPrefix("LARSEN PO", fields), "[LARSEN PO · PO · L&T · Ref PO-1]")
    assert.equal(chunkContextPrefix("Brochure", null), "[Brochure]")
  })
})
