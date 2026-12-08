import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  FOLLOWUP_MARKER,
  FollowupStreamSplitter,
  createNdjsonParser,
  createSseParser,
  encodeSseEvent,
  parseFollowupLines,
  splitFollowups,
} from "../src/services/ai/stream.js"

/** Feed text to a splitter in fixed-size pieces; return what was shown. */
function streamThrough(text: string, size: number) {
  const splitter = new FollowupStreamSplitter()
  let shown = ""
  for (let i = 0; i < text.length; i += size) {
    shown += splitter.push(text.slice(i, i + size))
  }
  const end = splitter.finish()
  return { shown: shown + end.rest, ...end }
}

describe("follow-up questions", () => {
  test("splitFollowups separates the answer from the questions", () => {
    const out = splitFollowups(
      `Shelf life is 6 months [1].\n${FOLLOWUP_MARKER}\n1. What is the coverage?\n- How to store it?\n"Is it waterproof?"`
    )
    assert.equal(out.answer, "Shelf life is 6 months [1].")
    assert.deepEqual(out.followups, ["What is the coverage?", "How to store it?", "Is it waterproof?"])
  })

  test("no marker: whole text is the answer", () => {
    assert.deepEqual(splitFollowups("  Just an answer.  "), { answer: "Just an answer.", followups: [] })
  })

  test("parseFollowupLines drops blanks, duplicates, too-short lines and caps at 3", () => {
    assert.deepEqual(parseFollowupLines("\nok\nA question?\na question?\nB?\nSecond one?\nThird one?\nFourth one?"), [
      "A question?",
      "Second one?",
      "Third one?",
    ])
  })

  test("streaming never shows the marker, whatever the chunk size", () => {
    const text = `The answer [1].\n${FOLLOWUP_MARKER}\nNext question one?\nNext question two?`
    for (const size of [1, 2, 3, 5, 7, 16, 1000]) {
      const out = streamThrough(text, size)
      assert.equal(out.shown, "The answer [1].\n", `chunk size ${size}`)
      assert.ok(!out.shown.includes("<<<"), `chunk size ${size}`)
      assert.deepEqual(out.followups, ["Next question one?", "Next question two?"])
      assert.equal(out.answer, "The answer [1].")
    }
  })

  test("text that only looks like the marker start is released at the end", () => {
    const out = streamThrough("Values are <<<5 and >>>3", 4)
    assert.equal(out.shown, "Values are <<<5 and >>>3")
    assert.deepEqual(out.followups, [])
  })
})

describe("provider stream parsers", () => {
  test("SSE parser handles events split across chunks and CRLF", () => {
    const got: string[] = []
    const p = createSseParser((d) => got.push(d))
    p.push('data: {"a":')
    p.push('1}\r\n\r\ndata: {"b":2}\n')
    p.push("\n: comment\nevent: x\ndata: last")
    p.end()
    assert.deepEqual(got, ['{"a":1}', '{"b":2}', "last"])
  })

  test("NDJSON parser yields complete lines only", () => {
    const got: string[] = []
    const p = createNdjsonParser((l) => got.push(l))
    p.push('{"x":1}\n{"y"')
    p.push(':2}\n\n{"z":3}')
    p.end()
    assert.deepEqual(got, ['{"x":1}', '{"y":2}', '{"z":3}'])
  })

  test("encodeSseEvent writes one well-formed event", () => {
    assert.equal(encodeSseEvent("delta", { text: "a\nb" }), 'event: delta\ndata: {"text":"a\\nb"}\n\n')
  })
})
