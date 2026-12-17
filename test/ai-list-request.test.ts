import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { parseListRequest, splitGluedConnectors, isFetchRequest } from "../src/services/ai/intent.js"
import { formatListAnswer, listResultCards } from "../src/services/ai/list.js"
import type { DocumentCandidate } from "../src/services/ai/shared.js"

const userMessage = `give me tdsof 
1.Mak tiles adhesive 200
2.mak tilo sil e- poxy
3.mak elastothane EMB 
4.mak elastothane EMB -SB 
5.mak envirocool 
6.mak elastocryl EMB 
7.mak elastocryl emw
8.sbr latex
9.makcreate mwp
10.mak epoxy primer 2k
11.mak poxy m 39
12.Mak poxy grout LB
13.Mak coal tar poxy
14.mak cracko sil
15.mak despatch
16.mak polyseal 
17.mak sil pu
18.mak hdpp
19.mak poly plast sam
20.mak dimpal board`

describe("parseListRequest", () => {
  test("reads the 20-item numbered list and the glued 'tdsof'", () => {
    const list = parseListRequest(userMessage)
    assert.ok(list)
    assert.deepEqual(list.typeTerms, ["tds"])
    assert.equal(list.items.length, 20)
    assert.equal(list.items[0], "Mak tiles adhesive 200")
    assert.equal(list.items[3], "mak elastothane EMB -SB")
    assert.equal(list.items[19], "mak dimpal board")
    assert.ok(isFetchRequest(userMessage))
  })

  test("bullets and ') ' numbering work too", () => {
    const list = parseListRequest("coa for:\n- mak premix\n- sbr latex\n3) mak primer")
    assert.deepEqual(list?.typeTerms, ["coa"])
    assert.deepEqual(list?.items, ["mak premix", "sbr latex", "mak primer"])
  })

  test("comma list after 'of'", () => {
    const list = parseListRequest("give me tds of mak premix, mak emulsion and mak primer")
    assert.deepEqual(list?.typeTerms, ["tds"])
    assert.deepEqual(list?.items, ["mak premix", "mak emulsion", "mak primer"])
  })

  test("ordinary single requests are not lists", () => {
    assert.equal(parseListRequest("give me tds of mak premix"), null)
    assert.equal(parseListRequest("give me po of firstchoice"), null)
    assert.equal(parseListRequest("tds of mak premix, latest version"), null)
    assert.equal(parseListRequest("invoice dated 5 May, 2026 from firstchoice"), null)
  })

  test("splitGluedConnectors only splits document-type words", () => {
    assert.equal(splitGluedConnectors("give me tdsof x"), "give me tds of x")
    assert.equal(splitGluedConnectors("coafor y"), "coa for y")
    assert.equal(splitGluedConnectors("proof of delivery"), "proof of delivery")
  })
})

function doc(id: string, title: string): DocumentCandidate {
  return {
    id, title, fileName: `${title}.pdf`, keyword: null, fileType: "PDF",
    description: null, summary: null, extractedText: null,
    score: 200, matchedTerms: [], phraseMatches: [],
  }
}

describe("list answer", () => {
  const list = { typeTerms: ["tds"], items: ["mak envirocool", "mak despatch", "sbr latex"] }
  const results = [
    { item: "mak envirocool", documents: [doc("a", "MAK_ENVIROCOOL_TDS")] },
    { item: "mak despatch", documents: [] },
    { item: "sbr latex", documents: [doc("b", "SBR_LATEX_TDS"), doc("a", "MAK_ENVIROCOOL_TDS")] },
  ]

  test("lists found items with their numbers and the missing ones", () => {
    const answer = formatListAnswer(list, results)
    assert.match(answer, /^Found the TDS for 2 of 3 items:/)
    assert.match(answer, /1\. mak envirocool — MAK_ENVIROCOOL_TDS/)
    assert.match(answer, /3\. sbr latex — SBR_LATEX_TDS/)
    assert.match(answer, /Not found \(1\):\n- mak despatch/)
  })

  test("nothing found says so plainly", () => {
    const none = formatListAnswer(list, results.map((r) => ({ ...r, documents: [] })))
    assert.match(none, /couldn't find the TDS for any of these 3 items/)
  })

  test("cards: one per document, de-duplicated, all shown as best", () => {
    const cards = listResultCards(results)
    assert.deepEqual(cards.map((c) => c.documentId), ["a", "b"])
    assert.ok(cards.every((c) => c.relevance === "best"))
  })
})
