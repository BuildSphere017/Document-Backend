/**
 * Table-aware text helpers.
 *
 * Goal: tables (POs, invoices, TDS sheets, price lists) should survive text
 * extraction as readable rows like "Item | Qty | Rate | Amount" instead of a
 * jumble of words, so chunks keep row context for search and AI answers.
 *
 * Everything in this file is pure (no I/O) so it can be unit tested.
 */

/** A positioned piece of text, e.g. a pdfjs text item. */
export interface PositionedText {
  str: string
  /** Left x coordinate. */
  x: number
  /** Baseline y coordinate (PDF space: larger = higher on the page). */
  y: number
  /** Rendered width; used to measure gaps between items. */
  width: number
  /** Font height, used to scale tolerances. */
  height?: number
}

/** One visual line: its cells in left-to-right order. */
export type Row = string[]

/** Pipe separator used for table rows everywhere. */
export const CELL_SEPARATOR = " | "

/**
 * Group positioned text items into visual rows, then split each row into
 * cells wherever the horizontal gap between items is large.
 *
 * - Items whose baselines differ by ≤ `yTolerance` are on the same row.
 * - Within a row, a gap wider than `cellGap` (or ~1.5× the font height)
 *   starts a new cell; smaller gaps join words with a space.
 *
 * Rows are returned top-to-bottom (descending y).
 */
export function groupItemsIntoRows(
  items: PositionedText[],
  yTolerance = 3,
  cellGap = 12,
): Row[] {
  const usable = items.filter((i) => i.str && i.str.trim() !== "")

  if (usable.length === 0) return []

  // Top of page first; left to right inside the same baseline.
  const sorted = [...usable].sort((a, b) => b.y - a.y || a.x - b.x)

  const lines: PositionedText[][] = []

  for (const item of sorted) {
    const line = lines[lines.length - 1]

    if (line && Math.abs(line[0].y - item.y) <= yTolerance) {
      line.push(item)
    } else {
      lines.push([item])
    }
  }

  return lines.map((line) => {
    const ordered = [...line].sort((a, b) => a.x - b.x)
    const cells: string[] = []
    let current = ""
    let prevEnd: number | null = null

    for (const item of ordered) {
      const text = item.str.replace(/\s+/g, " ").trim()

      if (!text) continue

      const gapLimit = Math.max(cellGap, (item.height ?? 0) * 1.5)
      const gap = prevEnd === null ? 0 : item.x - prevEnd

      if (prevEnd !== null && gap > gapLimit) {
        if (current) cells.push(current)
        current = text
      } else {
        current = current ? `${current} ${text}` : text
      }

      prevEnd = item.x + Math.max(0, item.width)
    }

    if (current) cells.push(current)

    return cells
  })
}

/** Render one row as "a | b | c" (empty cells dropped, pipes escaped). */
export function rowToPipeLine(row: Row): string {
  return row
    .map((c) => c.replace(/\s+/g, " ").replace(/\|/g, "/").trim())
    .filter(Boolean)
    .join(CELL_SEPARATOR)
}

/**
 * Turn rows into text. Runs of at least `minRows` (default 3) consecutive rows that each
 * have ≥ 2 cells are treated as a table and emitted as pipe lines; every
 * other row is emitted as plain text (cells joined by a space).
 *
 * Returns the text and whether any table region was detected.
 */
export function rowsToText(
  rows: Row[],
  minRows = 3,
): { text: string; hasTable: boolean } {
  const out: string[] = []
  let hasTable = false
  let i = 0

  while (i < rows.length) {
    if (rows[i].length >= 2) {
      let j = i

      while (j < rows.length && rows[j].length >= 2) j++

      if (j - i >= minRows) {
        hasTable = true
        for (let k = i; k < j; k++) out.push(rowToPipeLine(rows[k]))
        i = j
        continue
      }
    }

    out.push(rows[i].join(" ").trim())
    i++
  }

  return { text: out.filter(Boolean).join("\n"), hasTable }
}

/* ------------------------------------------------------------------ */
/* HTML tables (DOCX via mammoth.convertToHtml)                        */
/* ------------------------------------------------------------------ */

const ENTITY_MAP: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITY_MAP[m.toLowerCase()] ?? m)
}

/** Strip tags from an HTML fragment, keeping line breaks for block tags. */
function htmlFragmentToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|ul|ol|blockquote|pre)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "• ")
      .replace(/<[^>]+>/g, ""),
  )
}

/** Convert one <table>…</table> HTML block into pipe-delimited rows. */
export function htmlTableToPipeRows(tableHtml: string): string {
  const rows: string[] = []
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi
  let rowMatch: RegExpExecArray | null

  while ((rowMatch = rowRe.exec(tableHtml))) {
    const cells: string[] = []
    const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi
    let cellMatch: RegExpExecArray | null

    while ((cellMatch = cellRe.exec(rowMatch[1]))) {
      cells.push(htmlFragmentToText(cellMatch[1]).replace(/\s+/g, " ").trim())
    }

    const line = rowToPipeLine(cells)
    if (line) rows.push(line)
  }

  return rows.join("\n")
}

/**
 * Convert an HTML document (e.g. mammoth output) to plain text where every
 * table becomes pipe-delimited rows and other content keeps paragraphs.
 */
export function htmlToTextWithTables(html: string): string {
  const parts: string[] = []
  const tableRe = /<table[^>]*>[\s\S]*?<\/table>/gi
  let last = 0
  let match: RegExpExecArray | null

  while ((match = tableRe.exec(html))) {
    parts.push(htmlFragmentToText(html.slice(last, match.index)))
    parts.push(`\n${htmlTableToPipeRows(match[0])}\n`)
    last = match.index + match[0].length
  }

  parts.push(htmlFragmentToText(html.slice(last)))

  return parts
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/* ------------------------------------------------------------------ */
/* Spreadsheets                                                        */
/* ------------------------------------------------------------------ */

/**
 * Render spreadsheet rows so each data row keeps its header context:
 *   "Sheet: Prices | Product: MAK Epoxy | Rate: 450 | Unit: kg"
 *
 * The header row is the first row with ≥ 2 non-empty cells. Rows before it
 * (titles) are kept as plain lines. Empty cells are skipped.
 */
export function sheetRowsToText(
  sheetName: string,
  rows: unknown[][],
): string {
  const asText = (v: unknown): string => {
    if (v === null || v === undefined) return ""
    if (v instanceof Date) {
      return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10)
    }
    return String(v).replace(/\s+/g, " ").trim()
  }

  const clean = rows
    .map((r) => (Array.isArray(r) ? r.map(asText) : []))
    .filter((r) => r.some(Boolean))

  if (clean.length === 0) return ""

  const headerIndex = clean.findIndex((r) => r.filter(Boolean).length >= 2)

  const lines: string[] = [`Sheet: ${sheetName}`]

  if (headerIndex === -1) {
    for (const r of clean) lines.push(r.filter(Boolean).join(" "))
    return lines.join("\n")
  }

  for (let i = 0; i < headerIndex; i++) {
    lines.push(clean[i].filter(Boolean).join(" "))
  }

  const header = clean[headerIndex]
  lines.push(rowToPipeLine(header))

  for (let i = headerIndex + 1; i < clean.length; i++) {
    const cells = clean[i]
      .map((value, c) => {
        if (!value) return ""
        const name = header[c]
        return name ? `${name}: ${value}` : value
      })
      .filter(Boolean)

    if (cells.length) {
      lines.push(rowToPipeLine([`Sheet: ${sheetName}`, ...cells]))
    }
  }

  return lines.join("\n")
}

/** True when a line looks like a pipe table row. */
export function isTableLine(line: string): boolean {
  return line.includes(CELL_SEPARATOR)
}
