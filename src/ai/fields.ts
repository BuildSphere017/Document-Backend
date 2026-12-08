import axios from "axios"
import { Prisma } from "@prisma/client"
import { env } from "../config/env.js"
import { getAIProvider } from "./ai.provider.js"

/**
 * Structured "key fields" for a document (party, PO number, date, amount…),
 * extracted once at processing time so questions like "L&T PO amount 2026"
 * can be answered exactly instead of guessed from text chunks.
 *
 * Normalisation helpers are pure and unit tested; `extractKeyFields` does the
 * single LLM call and never throws.
 */

export const DOC_KINDS = [
  "PO",
  "INVOICE",
  "TDS",
  "APPROVAL",
  "QUOTATION",
  "LETTER",
  "OTHER",
] as const

export type DocKind = (typeof DOC_KINDS)[number]

export interface KeyFields {
  docKind: DocKind | null
  partyName: string | null
  referenceNumber: string | null
  /** ISO date (YYYY-MM-DD). */
  documentDate: string | null
  amount: number | null
  currency: string | null
  productNames: string[]
  summary: string | null
}

/** Max characters of document text sent to the model. */
export const FIELDS_INPUT_CHARS = 15_000

/* ------------------------------------------------------------------ */
/* Normalisation (pure)                                                */
/* ------------------------------------------------------------------ */

const KIND_PATTERNS: [DocKind, RegExp][] = [
  ["PO", /\b(p\.?\s?o\.?|purchase\s*order|work\s*order|w\.?o\.?)\b/i],
  ["INVOICE", /\b(invoice|bill|tax\s*invoice|proforma)\b/i],
  ["TDS", /\b(tds|technical\s*data\s*sheet|data\s*sheet|product\s*data)\b/i],
  ["QUOTATION", /\b(quotation|quote|offer|estimate|price\s*list)\b/i],
  ["APPROVAL", /\b(approval|approved|sanction|memo|certificate|vendor\s*registration)\b/i],
  ["LETTER", /\b(letter|correspondence|notice)\b/i],
]

/** Map free text ("Purchase Order", "po", "Technical data sheet") to a kind. */
export function normalizeDocKind(value: unknown): DocKind | null {
  if (typeof value !== "string" || !value.trim()) return null

  const upper = value.trim().toUpperCase()

  if ((DOC_KINDS as readonly string[]).includes(upper)) return upper as DocKind

  for (const [kind, re] of KIND_PATTERNS) {
    if (re.test(value)) return kind
  }

  return "OTHER"
}

const CURRENCY_PATTERNS: [string, RegExp][] = [
  ["INR", /₹|\brs\.?|\binr\b|\brupees?\b/i],
  ["USD", /\$|\busd\b|\bdollars?\b/i],
  ["EUR", /€|\beur\b|\beuros?\b/i],
  ["GBP", /£|\bgbp\b/i],
]

/** Detect a currency code from text such as "₹ 1,200" or "USD 50". */
export function detectCurrency(value: unknown): string | null {
  if (typeof value !== "string") return null

  for (const [code, re] of CURRENCY_PATTERNS) {
    if (re.test(value)) return code
  }

  const code = value.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(code) ? code : null
}

/**
 * Parse an amount written the Indian or international way:
 *   "₹1,25,000.00" → 125000
 *   "Rs. 1.25 lakh" → 125000
 *   "2.5 crore" → 25000000
 *   "USD 1,200.50" → 1200.5
 *   "12k" → 12000
 * Returns null when no number is found or it isn't finite/positive.
 */
export function parseAmount(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null
  }

  if (typeof value !== "string") return null

  const text = value.toLowerCase().replace(/\s+/g, " ")
  const match = text.match(/(\d[\d,]*(?:\.\d+)?)/)

  if (!match) return null

  const base = Number(match[1].replace(/,/g, ""))

  if (!Number.isFinite(base)) return null

  const after = text.slice((match.index ?? 0) + match[1].length)

  let multiplier = 1

  if (/^\s*(crores?|cr\.?)\b/.test(after)) multiplier = 1e7
  else if (/^\s*(lakhs?|lacs?|lac|l)\b/.test(after)) multiplier = 1e5
  else if (/^\s*(million|mn|m)\b/.test(after)) multiplier = 1e6
  else if (/^\s*(thousand|k)\b/.test(after)) multiplier = 1e3

  const result = Math.round(base * multiplier * 100) / 100

  return result >= 0 ? result : null
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
}

function toIso(y: number, m: number, d: number): string | null {
  if (y < 100) y += y >= 70 ? 1900 : 2000
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null

  const date = new Date(Date.UTC(y, m - 1, d))

  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    return null
  }

  return date.toISOString().slice(0, 10)
}

/**
 * Parse common date formats into ISO (YYYY-MM-DD). Numeric dates are read
 * day-first (Indian convention) unless the first part is a 4-digit year.
 *   "2026-03-15", "15/03/2026", "15-03-26", "15.03.2026",
 *   "15 Mar 2026", "March 15, 2026", "15th March 2026"
 */
export function parseDocDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null

  const text = value.trim().toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, "$1")

  let m = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) return toIso(+m[1], +m[2], +m[3])

  m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/)
  if (m) return toIso(+m[3], +m[2], +m[1])

  const monthOf = (word: string): number | undefined =>
    MONTHS[word.slice(0, 4)] ?? MONTHS[word.slice(0, 3)]

  m = text.match(/^(\d{1,2})[\s-]+([a-z]{3,9})\.?[\s,-]+(\d{2,4})\b/)
  if (m) {
    const month = monthOf(m[2])
    if (month) return toIso(+m[3], month, +m[1])
  }

  m = text.match(/^([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{2,4})\b/)
  if (m) {
    const month = monthOf(m[1])
    if (month) return toIso(+m[3], month, +m[2])
  }

  return null
}

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null

  const text = value.replace(/\s+/g, " ").trim()

  if (!text || /^(n\/?a|none|null|unknown|not (found|available|mentioned))$/i.test(text)) {
    return null
  }

  return text.slice(0, max)
}

/** Turn raw model output into clean, typed fields. Never throws. */
export function normalizeFields(raw: unknown): KeyFields {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>

  const amountRaw = r.amount ?? r.totalAmount ?? r.total
  const currency =
    detectCurrency(r.currency) ??
    (typeof amountRaw === "string" ? detectCurrency(amountRaw) : null)

  const amount = parseAmount(amountRaw)

  const products = Array.isArray(r.productNames)
    ? r.productNames
    : Array.isArray(r.products)
      ? r.products
      : []

  return {
    docKind: normalizeDocKind(r.docKind ?? r.documentType),
    partyName: cleanString(r.partyName ?? r.customerName ?? r.party, 200),
    referenceNumber: cleanString(r.referenceNumber ?? r.poNumber ?? r.reference, 120),
    documentDate: parseDocDate(r.documentDate ?? r.date),
    amount,
    currency: amount === null ? null : (currency ?? null),
    productNames: [
      ...new Set(
        products
          .map((p) => cleanString(p, 120))
          .filter((p): p is string => Boolean(p)),
      ),
    ].slice(0, 20),
    summary: cleanString(r.summary, 300),
  }
}

/** True when at least one meaningful field was found. */
export function hasAnyField(fields: KeyFields): boolean {
  return Boolean(
    (fields.docKind && fields.docKind !== "OTHER") ||
      fields.partyName ||
      fields.referenceNumber ||
      fields.documentDate ||
      fields.amount !== null ||
      fields.productNames.length,
  )
}

/** Parse JSON that may be wrapped in ```json fences or surrounded by text. */
export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "")

  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf("{")
    const end = trimmed.lastIndexOf("}")

    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        return null
      }
    }

    return null
  }
}

/* ------------------------------------------------------------------ */
/* Extraction (LLM)                                                    */
/* ------------------------------------------------------------------ */

const INSTRUCTIONS = `
You extract key fields from a company business document (Indian bitumen / road-construction chemicals company).
Use ONLY the document content. If a field is not clearly present, return null (or [] for lists). Never guess.

Fields:
- docKind: one of PO, INVOICE, TDS, APPROVAL, QUOTATION, LETTER, OTHER
  (PO = purchase/work order; TDS = technical data sheet; APPROVAL = approval letter, memo, certificate, vendor registration)
- partyName: the OTHER company/customer/vendor/authority named (not MAKPHALT / M.K. Petro Products itself)
- referenceNumber: PO / invoice / memo / quotation / reference number exactly as written
- documentDate: the document's own date as YYYY-MM-DD
- amount: the grand total / order value as a plain number (no commas, no currency); null if none
- currency: ISO code like INR or USD; null if no amount
- productNames: product names mentioned (max 10)
- summary: one short sentence describing the document
`.trim()

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    docKind: { type: "STRING", enum: [...DOC_KINDS] },
    partyName: { type: "STRING", nullable: true },
    referenceNumber: { type: "STRING", nullable: true },
    documentDate: { type: "STRING", nullable: true },
    amount: { type: "NUMBER", nullable: true },
    currency: { type: "STRING", nullable: true },
    productNames: { type: "ARRAY", items: { type: "STRING" } },
    summary: { type: "STRING", nullable: true },
  },
  required: ["docKind", "productNames"],
}

function buildInput(text: string, title: string, fileName: string): string {
  return `TITLE: ${title}\nFILE NAME: ${fileName}\n\nDOCUMENT CONTENT:\n${text.slice(0, FIELDS_INPUT_CHARS)}`
}

async function callGeminiJson(input: string): Promise<unknown> {
  const model = env.ai.geminiChatModel

  const request = () =>
    axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
        contents: [{ role: "user", parts: [{ text: input }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
        },
      },
      {
        headers: {
          "x-goog-api-key": env.ai.geminiApiKey,
          "Content-Type": "application/json",
        },
        timeout: 30_000,
      },
    )

  let data: any

  try {
    ;({ data } = await request())
  } catch (err: any) {
    // One polite retry on rate limiting; anything else bubbles up.
    if (err?.response?.status !== 429) throw err
    await new Promise((resolve) => setTimeout(resolve, 3000))
    ;({ data } = await request())
  }

  const text =
    data?.candidates?.[0]?.content?.parts
      ?.map((p: any) => p?.text ?? "")
      .join("") ?? ""

  return parseJsonLoose(text)
}

async function callProviderJson(input: string): Promise<unknown> {
  const reply = await getAIProvider().chat(
    `${INSTRUCTIONS}\n\nReturn ONLY a JSON object with exactly these keys: docKind, partyName, referenceNumber, documentDate, amount, currency, productNames, summary.`,
    input,
  )

  return parseJsonLoose(reply)
}

/** Result of one extraction attempt. `ok: false` means "try again later". */
export interface KeyFieldsResult {
  fields: KeyFields | null
  ok: boolean
}

/**
 * Extract key fields for a document. Never throws.
 *
 * - ok: true,  fields: {...} → fields found
 * - ok: true,  fields: null  → nothing useful in the document / AI not configured
 * - ok: false, fields: null  → the AI call failed (network, rate limit…); retry later
 */
export async function tryExtractKeyFields(
  text: string,
  title: string,
  fileName: string,
): Promise<KeyFieldsResult> {
  if (!text.trim()) return { fields: null, ok: true }

  const provider = env.ai.provider
  const input = buildInput(text, title, fileName)

  try {
    let raw: unknown

    if (provider === "gemini") {
      if (!env.ai.geminiApiKey) return { fields: null, ok: true }
      raw = await callGeminiJson(input)
    } else if (provider === "openai" && !env.ai.openaiApiKey) {
      return { fields: null, ok: true }
    } else {
      raw = await callProviderJson(input)
    }

    if (!raw) return { fields: null, ok: true }

    const fields = normalizeFields(raw)

    return {
      fields: hasAnyField(fields) || fields.summary ? fields : null,
      ok: true,
    }
  } catch (err: any) {
    // Sanitised: never log axios config/headers (API keys).
    console.error(
      "[fields] extraction failed:",
      err?.response?.status ?? "",
      err?.response?.data?.error?.message ?? err?.message ?? String(err),
    )
    return { fields: null, ok: false }
  }
}

/** Convenience wrapper: the fields, or null when none / failed. */
export async function extractKeyFields(
  text: string,
  title: string,
  fileName: string,
): Promise<KeyFields | null> {
  return (await tryExtractKeyFields(text, title, fileName)).fields
}

/**
 * Prisma data for the key-field columns. When the attempt failed
 * (`attempted: false`) `fieldsExtractedAt` stays null so the backfill
 * script retries it later.
 */
export function fieldsToColumns(
  fields: KeyFields | null,
  attempted = true,
) {
  return {
    fields: fields
      ? (fields as unknown as Prisma.InputJsonObject)
      : Prisma.DbNull,
    docKind: fields?.docKind ?? null,
    partyName: fields?.partyName ?? null,
    referenceNumber: fields?.referenceNumber ?? null,
    documentDate: fields?.documentDate
      ? new Date(`${fields.documentDate}T00:00:00Z`)
      : null,
    amount: fields?.amount ?? null,
    currency: fields?.currency ?? null,
    fieldsExtractedAt: attempted ? new Date() : null,
  }
}

/** Short context line prefixed to each chunk before embedding. */
export function chunkContextPrefix(
  title: string,
  fields: KeyFields | null,
): string {
  const parts = [title.trim()]

  if (fields?.docKind && fields.docKind !== "OTHER") parts.push(fields.docKind)
  if (fields?.partyName) parts.push(fields.partyName)
  if (fields?.referenceNumber) parts.push(`Ref ${fields.referenceNumber}`)

  return `[${parts.filter(Boolean).join(" · ")}]`
}
