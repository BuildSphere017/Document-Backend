/**
 * AI search evaluation.
 *
 *   npm run eval                                   # retrieval only (read-only)
 *   npm run eval -- --answers                      # also ask the LLM (writes AI activity logs)
 *   npm run eval -- --only hing                    # ids / types / langs containing "hing"
 *   npm run eval -- --compare scripts/eval/results/<file>.json
 *   npm run eval -- --user <userId> --role SALES   # evaluate as a specific user
 *   npm run eval -- --delay 500                    # ms between questions (default 300)
 *
 * Retrieval mode calls rankedSearch() directly, so nothing is written to the
 * database. It still calls the AI provider for embeddings (and, for
 * follow-ups / Hindi, a short rewrite or translation).
 *
 * Metrics (questions with expectDocs only):
 *   hit@1, hit@5 — an expected document is the 1st / in the top 5 results
 *   MRR          — mean of 1/rank of the first expected document (0 if absent)
 *   latency      — p50 / p95 of the retrieval call
 * With --answers: citation rate (answer has [n] and citations) and keyword
 * recall (expected keywords present in the answer).
 */
import "dotenv/config"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Role } from "@prisma/client"
import { prisma } from "../../src/config/prisma.js"
import { aiService, rankedSearch } from "../../src/services/ai/index.js"
import { standaloneQuery } from "../../src/services/ai/followup.js"
import type { ChatTurn } from "../../src/services/ai/followup.js"

interface EvalQuestion {
  id: string
  type: string
  lang: string
  question: string
  expectDocs: string[]
  keywords?: string[]
  history?: ChatTurn[]
  note?: string
}

interface QuestionResult {
  id: string
  type: string
  lang: string
  question: string
  searchQuery: string
  scored: boolean
  rank: number | null
  hit1: boolean
  hit5: boolean
  rr: number
  latencyMs: number
  top: string[]
  error?: string
  answer?: {
    cited: boolean
    keywordRecall: number | null
    latencyMs: number
    snippet: string
    error?: string
  }
}

interface Summary {
  questions: number
  scored: number
  hit1: number
  hit5: number
  mrr: number
  latencyP50: number
  latencyP95: number
  errors: number
  byType: Record<string, { n: number; hit1: number; hit5: number; mrr: number }>
  byLang: Record<string, { n: number; hit1: number; hit5: number; mrr: number }>
  answers?: { n: number; citationRate: number; keywordRecall: number | null; latencyP50: number }
}

const here = dirname(fileURLToPath(import.meta.url))

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i !== -1 ? process.argv[i + 1] : undefined
}

const withAnswers = process.argv.includes("--answers")
const only = argValue("--only")?.toLowerCase()
const compareFile = argValue("--compare")
const delayMs = Math.max(0, Number(argValue("--delay") ?? 300))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export function matchRank(results: { title: string; fileName: string }[], expect: string[]): number | null {
  const needles = expect.map((e) => e.toLowerCase())
  const index = results.findIndex((r) =>
    needles.some((n) => r.title?.toLowerCase().includes(n) || r.fileName?.toLowerCase().includes(n))
  )
  return index === -1 ? null : index + 1
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return Math.round(sorted[Math.max(0, i)])
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`
const round3 = (x: number) => Math.round(x * 1000) / 1000

function group(rows: QuestionResult[], key: "type" | "lang") {
  const out: Summary["byType"] = {}
  for (const row of rows.filter((r) => r.scored)) {
    const g = (out[row[key]] ??= { n: 0, hit1: 0, hit5: 0, mrr: 0 })
    g.n++
    g.hit1 += row.hit1 ? 1 : 0
    g.hit5 += row.hit5 ? 1 : 0
    g.mrr += row.rr
  }
  for (const g of Object.values(out)) {
    g.hit1 = round3(g.hit1 / g.n)
    g.hit5 = round3(g.hit5 / g.n)
    g.mrr = round3(g.mrr / g.n)
  }
  return out
}

function summarize(rows: QuestionResult[]): Summary {
  const scored = rows.filter((r) => r.scored)
  const n = scored.length || 1
  const summary: Summary = {
    questions: rows.length,
    scored: scored.length,
    hit1: round3(scored.filter((r) => r.hit1).length / n),
    hit5: round3(scored.filter((r) => r.hit5).length / n),
    mrr: round3(scored.reduce((s, r) => s + r.rr, 0) / n),
    latencyP50: percentile(rows.filter((r) => !r.error).map((r) => r.latencyMs), 50),
    latencyP95: percentile(rows.filter((r) => !r.error).map((r) => r.latencyMs), 95),
    errors: rows.filter((r) => r.error).length,
    byType: group(rows, "type"),
    byLang: group(rows, "lang"),
  }

  const answered = rows.filter((r) => r.answer && !r.answer.error)
  if (answered.length) {
    const recalls = answered.map((r) => r.answer!.keywordRecall).filter((x): x is number => x !== null)
    summary.answers = {
      n: answered.length,
      citationRate: round3(answered.filter((r) => r.answer!.cited).length / answered.length),
      keywordRecall: recalls.length ? round3(recalls.reduce((a, b) => a + b, 0) / recalls.length) : null,
      latencyP50: percentile(answered.map((r) => r.answer!.latencyMs), 50),
    }
  }
  return summary
}

async function resolveUser(): Promise<{ id: string; role: Role }> {
  const userId = argValue("--user")
  if (userId) return { id: userId, role: (argValue("--role") ?? "ADMIN") as Role }

  const admin = await prisma.user.findFirst({
    where: { role: "ADMIN", status: "ACTIVE" },
    select: { id: true, role: true },
    orderBy: { createdAt: "asc" },
  })
  if (!admin) throw new Error("No active ADMIN user found; pass --user <id> --role <ROLE>.")
  return admin
}

function printComparison(current: Summary, previousPath: string) {
  const previous = JSON.parse(readFileSync(previousPath, "utf8")) as { summary: Summary; results: QuestionResult[] }
  const p = previous.summary
  const delta = (a: number, b: number, asPct = true) => {
    const d = a - b
    const sign = d > 0 ? "+" : ""
    return asPct ? `${sign}${(d * 100).toFixed(1)} pts` : `${sign}${Math.round(d)} ms`
  }
  console.log(`\nCompared with ${previousPath}`)
  console.log(`  hit@1  ${pct(p.hit1)} → ${pct(current.hit1)}  (${delta(current.hit1, p.hit1)})`)
  console.log(`  hit@5  ${pct(p.hit5)} → ${pct(current.hit5)}  (${delta(current.hit5, p.hit5)})`)
  console.log(`  MRR    ${p.mrr.toFixed(3)} → ${current.mrr.toFixed(3)}  (${(current.mrr - p.mrr >= 0 ? "+" : "") + (current.mrr - p.mrr).toFixed(3)})`)
  console.log(`  p50    ${p.latencyP50} ms → ${current.latencyP50} ms  (${delta(current.latencyP50, p.latencyP50, false)})`)
  console.log(`  p95    ${p.latencyP95} ms → ${current.latencyP95} ms  (${delta(current.latencyP95, p.latencyP95, false)})`)
  return previous.results
}

async function main() {
  const file = JSON.parse(readFileSync(join(here, "questions.json"), "utf8")) as { questions: EvalQuestion[] }
  const questions = file.questions.filter(
    (q) => !only || q.id.toLowerCase().includes(only) || q.type === only || q.lang === only
  )
  const user = await resolveUser()

  console.log(`Evaluating ${questions.length} questions as ${user.role} (${withAnswers ? "retrieval + answers" : "retrieval only"})\n`)

  const rows: QuestionResult[] = []

  for (const q of questions) {
    const row: QuestionResult = {
      id: q.id,
      type: q.type,
      lang: q.lang,
      question: q.question,
      searchQuery: q.question,
      scored: q.expectDocs.length > 0,
      rank: null,
      hit1: false,
      hit5: false,
      rr: 0,
      latencyMs: 0,
      top: [],
    }

    const started = Date.now()
    try {
      // Follow-ups are rewritten exactly as the chat does before searching.
      row.searchQuery = q.history?.length ? await standaloneQuery(q.question, q.history) : q.question
      const results = await rankedSearch(row.searchQuery, user.id, user.role, 10)
      row.latencyMs = Date.now() - started
      row.top = results.slice(0, 5).map((r) => r.title)
      row.rank = matchRank(results, q.expectDocs)
      row.hit1 = row.rank === 1
      row.hit5 = row.rank !== null && row.rank <= 5
      row.rr = row.rank ? 1 / row.rank : 0
    } catch (error: any) {
      row.latencyMs = Date.now() - started
      row.error = error?.message ?? String(error)
    }

    if (withAnswers) {
      const answerStart = Date.now()
      try {
        const answer = await aiService.chat(q.question, user.id, user.role, "AI eval", undefined, q.history)
        const text = answer.answer ?? ""
        const lower = text.toLowerCase()
        const keywords = q.keywords ?? []
        row.answer = {
          cited: /\[\d+(?:\s*,\s*\d+)*\]/.test(text) && answer.citations.length > 0,
          keywordRecall: keywords.length
            ? keywords.filter((k) => lower.includes(k.toLowerCase())).length / keywords.length
            : null,
          latencyMs: Date.now() - answerStart,
          snippet: text.slice(0, 200),
        }
      } catch (error: any) {
        row.answer = {
          cited: false,
          keywordRecall: null,
          latencyMs: Date.now() - answerStart,
          snippet: "",
          error: error?.message ?? String(error),
        }
      }
    }

    rows.push(row)

    const mark = row.error ? "ERR" : !row.scored ? " - " : row.hit1 ? " ✓1" : row.hit5 ? ` ✓${row.rank}` : row.rank ? ` ~${row.rank}` : " ✗ "
    const rewrite = row.searchQuery !== q.question ? `  → "${row.searchQuery}"` : ""
    console.log(`${mark}  ${String(row.latencyMs).padStart(5)} ms  [${q.lang}/${q.type}] ${q.question}${rewrite}`)
    if (row.error) console.log(`        error: ${row.error}`)
    else if (row.scored && !row.hit5) console.log(`        top: ${row.top.slice(0, 3).join(" | ") || "(no results)"}`)
    if (row.answer?.error) console.log(`        answer error: ${row.answer.error}`)

    if (delayMs) await sleep(delayMs)
  }

  const summary = summarize(rows)

  console.log("\n──────── Summary ────────")
  console.log(`Questions ${summary.questions} (scored ${summary.scored}, errors ${summary.errors})`)
  console.log(`hit@1 ${pct(summary.hit1)}   hit@5 ${pct(summary.hit5)}   MRR ${summary.mrr.toFixed(3)}`)
  console.log(`latency p50 ${summary.latencyP50} ms   p95 ${summary.latencyP95} ms`)

  const table = (title: string, groups: Summary["byType"]) => {
    console.log(`\n${title}`)
    for (const [key, g] of Object.entries(groups)) {
      console.log(`  ${key.padEnd(10)} n=${String(g.n).padStart(2)}  hit@1 ${pct(g.hit1).padStart(6)}  hit@5 ${pct(g.hit5).padStart(6)}  MRR ${g.mrr.toFixed(3)}`)
    }
  }
  table("By type", summary.byType)
  table("By language", summary.byLang)

  if (summary.answers) {
    const a = summary.answers
    console.log(`\nAnswers n=${a.n}  cited ${pct(a.citationRate)}  keyword recall ${a.keywordRecall === null ? "n/a" : pct(a.keywordRecall)}  p50 ${a.latencyP50} ms`)
  }

  if (compareFile) {
    const previousRows = printComparison(summary, compareFile)
    const before = new Map(previousRows.map((r) => [r.id, r]))
    const changes = rows
      .filter((r) => r.scored && before.has(r.id) && before.get(r.id)!.hit5 !== r.hit5)
      .map((r) => `  ${r.hit5 ? "now passing" : "now failing"}: ${r.id}`)
    if (changes.length) console.log(changes.join("\n"))
  }

  const outDir = join(here, "results")
  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const outFile = join(outDir, `${stamp}.json`)
  writeFileSync(
    outFile,
    JSON.stringify({ createdAt: new Date().toISOString(), mode: withAnswers ? "answers" : "retrieval", role: user.role, summary, results: rows }, null, 2)
  )
  console.log(`\nSaved ${outFile}`)
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
