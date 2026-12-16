import { quickComplete } from "../../ai/ai.provider.js"
import { logSnippet } from "./shared.js"

/**
 * Hindi / Hinglish query handling for retrieval.
 *
 * Users ask things like "bitupoxy ka drying time kitna hai",
 * "L&T ka PO dikhao" or "बिटुपॉक्सी का सूखने का समय". The answer is still
 * written in the user's language (see the chat prompt); this module only
 * builds a cleaner query for keyword / full-text / vector search:
 *
 *  1. Hinglish & Hindi filler words (ka, ki, hai, kitna, dikhao, का, है…)
 *     are dropped.
 *  2. Common domain words are mapped to English (दाम/कीमत → price,
 *     सूखने → drying, daam → price, L&T → larsen toubro…).
 *  3. If Devanagari is still left after that, the query is translated to
 *     English with a short, cached LLM call (skipped on failure).
 */

/** Romanised Hinglish + Devanagari function words ignored for search. */
export const HINGLISH_STOPWORDS = new Set([
  // romanised Hinglish
  "ka", "ki", "ke", "ko", "kya", "kyaa", "kitna", "kitni", "kitne", "hai", "hain", "he",
  "ho", "hota", "hoti", "hote", "tha", "thi", "the", "se", "me", "mein", "mai",
  "par", "pe", "aur", "ya", "bhi", "wala", "wali", "wale", "dikhao", "dikha", "dikhado",
  "dikhaiye", "batao", "bata", "bataiye", "batado", "bhejo", "bhej", "bhejdo", "do", "dena",
  "dedo", "chahiye", "chaiye", "kaise", "kab", "kahan", "kaha", "kaun", "kon", "konsa",
  "kaunsa", "kaunse", "konse", "mujhe", "muje", "hume", "hamein", "humein", "mera", "meri",
  "mere", "hamara", "hamari", "apna", "apni", "liye", "lie", "raha", "rahi", "rahe", "sakte",
  "sakta", "sakti", "sab", "sabhi", "saare", "sare", "jo", "kuch", "plz", "pls", "please",
  "nikalo", "nikal", "laao", "lao", "yaar", "ji", "na", "nahi", "toh", "to", "abhi",
  // Devanagari
  "का", "की", "के", "को", "क्या", "कितना", "कितनी", "कितने", "है", "हैं", "हो", "था", "थी",
  "थे", "से", "में", "मैं", "पर", "और", "या", "भी", "वाला", "वाली", "वाले", "दिखाओ",
  "दिखाइए", "बताओ", "बताइए", "बताएं", "भेजो", "भेजिए", "चाहिए", "कैसे", "कब", "कहाँ",
  "कहां", "कौन", "कौनसा", "मुझे", "हमें", "मेरा", "मेरी", "मेरे", "लिए", "सभी", "सब",
  "जो", "कुछ", "दो", "दें", "दीजिए", "कृपया", "होता", "होती", "होते", "रहा", "रही", "रहे",
])

/** Hindi / Hinglish domain words → English search terms. */
export const HINDI_TERM_MAP: Record<string, string> = {
  // price
  "दाम": "price", "कीमत": "price", "क़ीमत": "price", "भाव": "price", "रेट": "rate",
  "मूल्य": "price", "daam": "price", "keemat": "price", "kimat": "price",
  "bhav": "price", "bhaav": "price",
  // drying / curing / time
  "सूखने": "drying", "सूखना": "drying", "सुखाने": "drying", "सूखता": "drying",
  "sukhne": "drying", "sukhna": "drying", "sukhane": "drying", "sookhne": "drying",
  "समय": "time", "टाइम": "time", "samay": "time", "waqt": "time", "वक्त": "time",
  "जमने": "curing", "jamne": "curing",
  // product properties
  "कवरेज": "coverage", "शेल्फ": "shelf", "लाइफ": "life", "उम्र": "life", "पॉट": "pot",
  "मोटाई": "thickness", "motai": "thickness", "तापमान": "temperature", "घनत्व": "density",
  "वजन": "weight", "वज़न": "weight", "wajan": "weight", "vajan": "weight",
  "मात्रा": "quantity", "matra": "quantity", "रंग": "colour", "rang": "colour",
  "इस्तेमाल": "application", "istemal": "application", "लगाने": "application",
  "lagane": "application", "तरीका": "method", "tarika": "method", "tareeka": "method",
  // products / materials
  "बिटुमेन": "bitumen", "डामर": "bitumen", "damar": "bitumen", "पेंट": "paint",
  "प्राइमर": "primer", "कोटिंग": "coating", "बिटुपॉक्सी": "bitupoxy", "इपोकोट": "epocoat",
  "पॉलीकोट": "polykote", "प्रीमिक्स": "premix",
  // documents
  "बिल": "bill", "चालान": "invoice", "ऑर्डर": "order", "पीओ": "po",
  "मंजूरी": "approval", "मंज़ूरी": "approval", "अनुमोदन": "approval", "manjuri": "approval",
  "manzoori": "approval", "दस्तावेज़": "document", "दस्तावेज": "document",
  "कोटेशन": "quotation", "पत्र": "letter", "पेमेंट": "payment", "भुगतान": "payment",
  "bhugtan": "payment",
}

/** Multi-character abbreviations expanded before tokenising. */
const ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\bl\s*&\s*t\b/gi, "larsen toubro"],
  [/\blnt\b/gi, "larsen toubro"],
  [/\bspcl\b/gi, "shapoorji pallonji"],
]

const DEVANAGARI = /\p{Script=Devanagari}/u

export function hasDevanagari(text: string): boolean {
  return DEVANAGARI.test(text)
}

/**
 * Remove Hinglish/Hindi filler and map domain words to English.
 * Returns the original (trimmed) query when nothing meaningful is left.
 */
export function normalizeSearchQuery(query: string): string {
  const original = query.trim()
  if (!original) return original

  let text = original.toLocaleLowerCase()
  for (const [pattern, replacement] of ABBREVIATIONS) {
    text = text.replace(pattern, ` ${replacement} `)
  }

  const tokens = text
    .replace(/[^\p{L}\p{M}\p{N}\-_./]+/gu, " ")
    .split(/\s+/)
    .map((token) => token.replace(/^[-_./]+|[-_./]+$/g, ""))
    .filter(Boolean)

  const kept: string[] = []
  for (const token of tokens) {
    if (HINGLISH_STOPWORDS.has(token)) continue
    const mapped = HINDI_TERM_MAP[token] ?? token
    if (kept[kept.length - 1] !== mapped) kept.push(mapped)
  }

  return kept.length ? kept.join(" ") : original
}

const translationCache = new Map<string, string>()
const TRANSLATION_CACHE_MAX = 300

/** Clean a model translation; null when unusable. */
export function cleanTranslation(text: string | null | undefined): string | null {
  if (!text) return null
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean)
    ?.replace(/^(english|translation|query)\s*:\s*/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim()

  if (!line || line.length > 300 || hasDevanagari(line)) return null
  return line
}

/**
 * Build the query used for retrieval. Never throws; falls back to the
 * normalised (or original) query.
 */
export async function retrievalQuery(query: string, signal?: AbortSignal): Promise<string> {
  const normalized = normalizeSearchQuery(query)
  if (!hasDevanagari(normalized)) return normalized

  const key = normalized.toLocaleLowerCase()
  const cached = translationCache.get(key)
  if (cached) return cached

  try {
    const text = await quickComplete(
      "Translate this Hindi search query for a company document library into a short English search query. " +
        "Keep product names, codes, numbers and party names exactly. Output only the English query.",
      normalized,
      { timeoutMs: 4_000, maxOutputTokens: 60, signal }
    )

    const translated = cleanTranslation(text)
    if (translated) {
      const result = normalizeSearchQuery(translated)
      if (translationCache.size >= TRANSLATION_CACHE_MAX) translationCache.clear()
      translationCache.set(key, result)
      console.log(`[ai:lang] "${logSnippet(query)}" → "${logSnippet(result)}"`)
      return result
    }
  } catch (error: any) {
    console.warn("[ai:lang] translation skipped:", error?.message ?? String(error))
  }

  return normalized
}

/** Test helper. */
export function clearTranslationCache() {
  translationCache.clear()
}
