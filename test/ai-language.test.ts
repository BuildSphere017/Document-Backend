import { test, describe } from "node:test"
import assert from "node:assert/strict"
import {
  normalizeSearchQuery,
  hasDevanagari,
  cleanTranslation,
  retrievalQuery,
} from "../src/services/ai/language.js"
import { isFetchRequest } from "../src/services/ai/intent.js"

describe("normalizeSearchQuery (Hinglish / Hindi)", () => {
  test("drops Hinglish filler words", () => {
    assert.equal(
      normalizeSearchQuery("bitupoxy ka drying time kitna hai"),
      "bitupoxy drying time",
    )
  })

  test("expands L&T and drops the fetch verb", () => {
    assert.equal(normalizeSearchQuery("L&T ka PO dikhao"), "larsen toubro po")
    assert.equal(normalizeSearchQuery("lnt ka po bhejo"), "larsen toubro po")
  })

  test("maps romanised Hindi domain words to English", () => {
    assert.equal(normalizeSearchQuery("epocoat ka daam kya hai"), "epocoat price")
    assert.equal(normalizeSearchQuery("polykote sukhne ka samay"), "polykote drying time")
  })

  test("maps Devanagari domain words and drops Devanagari filler", () => {
    assert.equal(normalizeSearchQuery("बिटुपॉक्सी का सूखने का समय क्या है"), "bitupoxy drying time")
    assert.equal(normalizeSearchQuery("प्राइमर की कीमत"), "primer price")
  })

  test("keeps codes, numbers and English untouched", () => {
    assert.equal(normalizeSearchQuery("MAK_EPOCOAT_CR_1100 pot life"), "mak_epocoat_cr_1100 pot life")
    assert.equal(normalizeSearchQuery("bill no-669"), "bill no-669")
  })

  test("returns the original when nothing meaningful is left", () => {
    assert.equal(normalizeSearchQuery("kya hai"), "kya hai")
    assert.equal(normalizeSearchQuery("   "), "")
  })

  test("collapses repeated mapped words", () => {
    assert.equal(normalizeSearchQuery("rate daam keemat"), "rate price")
  })
})

describe("hasDevanagari / cleanTranslation", () => {
  test("detects Devanagari script", () => {
    assert.equal(hasDevanagari("बिटुमेन"), true)
    assert.equal(hasDevanagari("bitumen ka rate"), false)
  })

  test("cleans model output and rejects untranslated text", () => {
    assert.equal(cleanTranslation('English: "bitumen primer coverage"\n'), "bitumen primer coverage")
    assert.equal(cleanTranslation("बिटुमेन"), null)
    assert.equal(cleanTranslation(""), null)
  })
})

describe("retrievalQuery", () => {
  test("Latin-script queries never call the model", async () => {
    assert.equal(await retrievalQuery("acryseal ka shelf life kitna hai"), "acryseal shelf life")
  })
})

describe("isFetchRequest (Hinglish)", () => {
  test("Hinglish show/send verbs are fetches", () => {
    assert.equal(isFetchRequest("L&T ka PO dikhao"), true)
    assert.equal(isFetchRequest("bansal pipe store ka bill bhejo"), true)
    assert.equal(isFetchRequest("HPGCL approval chahiye"), true)
    assert.equal(isFetchRequest("एचपीजीसीएल की मंजूरी दिखाओ"), true)
  })

  test("Hinglish questions are answered from content", () => {
    assert.equal(isFetchRequest("bitupoxy ka drying time kitna hai"), false)
    assert.equal(isFetchRequest("approval kya hai"), false)
    assert.equal(isFetchRequest("बिटुपॉक्सी का सूखने का समय क्या है"), false)
  })
})
