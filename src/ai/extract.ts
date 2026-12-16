import type { FileType } from "@prisma/client"
import { getAIProvider } from "./ai.provider.js"
import { env } from "../config/env.js"
import { envMs, withTimeout } from "./timeout.js"
import {
  groupItemsIntoRows,
  htmlToTextWithTables,
  isTableLine,
  rowsToText,
  sheetRowsToText,
  type PositionedText,
} from "./tables.js"

/**
 * Extract text from supported document types.
 *
 * PDF:
 *   1. Try normal PDF text extraction.
 *   2. If little/no text is found, try OCR page-by-page.
 *
 * DOCX:
 *   Extract normal document text.
 *
 * XLSX:
 *   Extract every worksheet.
 *
 * IMAGE:
 *   Gemini Vision first, Tesseract fallback.
 */
/**
 * Thrown when a file could not be read (corrupt file, OCR engines failed…),
 * as opposed to a file that genuinely contains no text (which returns "").
 */
export class ExtractionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ExtractionError"
  }
}

export interface ExtractOptions {
  /** Stop OCR between pages once aborted (pipeline job timeout). */
  signal?: AbortSignal
}

/**
 * Returns "" only when the file genuinely has no text. Real extraction
 * failures throw an ExtractionError so the pipeline can mark the document
 * FAILED instead of a misleading READY-with-no-text.
 */
export async function extractText(
  buffer: Buffer,
  fileType: FileType,
  mimeType: string,
  options: ExtractOptions = {}
): Promise<string> {
  try {
    if (fileType === "PDF") {
      return await extractFromPdf(buffer, options)
    }

    if (fileType === "DOCX") {
      // Legacy Word 97-2003 (.doc) files are OLE compound documents,
      // which mammoth can't read.
      return isOleCompoundFile(buffer)
        ? await extractFromLegacyDoc(buffer)
        : await extractFromDocx(buffer)
    }

    if (fileType === "PPT") {
      return isOleCompoundFile(buffer)
        ? "" // legacy .ppt is no longer accepted on upload
        : await extractFromPptx(buffer)
    }

    if (fileType === "XLSX") {
      return await extractFromXlsx(buffer)
    }

    if (
      fileType === "IMAGE" ||
      mimeType.toLowerCase().startsWith("image/")
    ) {
      return await extractFromImage(
        buffer,
        mimeType
      )
    }
  } catch (err) {
    const message = (err as Error)?.message ?? String(err)

    console.error(
      `[extract] failed for ${fileType}:`,
      message
    )

    if (err instanceof ExtractionError) throw err

    throw new ExtractionError(
      `Text extraction failed (${fileType}): ${message}`.slice(0, 500)
    )
  }

  return ""
}

/**
 * Extract PDF text.
 *
 * Normal PDFs are handled by pdf-parse.
 * Scanned PDFs are sent through OCR when
 * normal extraction produces little/no text.
 */
async function extractFromPdf(
  buffer: Buffer,
  options: ExtractOptions = {}
): Promise<string> {
  let parsedText = ""
  let pageCount: number | undefined
  let parseError: string | null = null

  try {
    const pdfParse =
      (await import("pdf-parse")).default

    const data =
      await pdfParse(buffer)

    parsedText =
      cleanExtractedText(
        data.text ?? ""
      )

    pageCount =
      Number(data.numpages) > 0 ? Number(data.numpages) : undefined

    console.log(
      `[extract:pdf] normal extraction: ${parsedText.length} chars, ${data.numpages ?? "?"} pages`
    )
  } catch (err) {
    parseError = (err as Error)?.message ?? String(err)

    console.error(
      "[extract:pdf] pdf-parse failed:",
      parseError
    )
  }

  /*
   * Normal text-based PDF (enough text per page; a scanned PDF with a
   * text cover page or stamp falls through to OCR).
   */
  if (
    hasUsefulText(parsedText, pageCount)
  ) {
    /*
     * Text PDF: if it contains tables, prefer a layout-aware
     * extraction that keeps table rows as "a | b | c" lines.
     */
    try {
      const layout =
        await extractPdfLayout(buffer)

      if (
        layout.hasTable &&
        layout.text.length >=
          parsedText.length * 0.7
      ) {
        console.log(
          `[extract:pdf] table layout detected: ${layout.text.length} chars`
        )

        return cleanExtractedText(
          layout.text
        )
      }
    } catch (err) {
      console.warn(
        "[extract:pdf] layout extraction failed:",
        (err as Error).message
      )
    }

    return parsedText
  }

  /*
   * Probably a scanned/image PDF.
   */
  console.log(
    "[extract:pdf] little/no text detected - trying PDF OCR"
  )

  let ocrText = ""

  try {
    ocrText =
      await extractPdfWithOcr(
        buffer,
        options
      )

    console.log(
      `[extract:pdf] OCR extracted ${ocrText.length} chars`
    )
  } catch (err) {
    const ocrError = (err as Error)?.message ?? String(err)

    console.error(
      "[extract:pdf] OCR failed:",
      ocrError
    )

    // Nothing at all could be read: that's a failure, not an empty file.
    if (!parsedText) {
      throw new ExtractionError(
        `PDF could not be read${parseError ? ` (parser: ${parseError})` : ""}; OCR failed: ${ocrError}`.slice(0, 500)
      )
    }
  }

  /*
   * Keep whichever of OCR / normal extraction found more text.
   */
  return ocrText.length > parsedText.length
    ? ocrText
    : parsedText
}

/** Max pages read for layout (table) extraction of text PDFs. */
const PDF_LAYOUT_MAX_PAGES = 200

/**
 * Layout-aware PDF text extraction using pdfjs text positions.
 * Items are grouped into visual rows; runs of multi-cell rows are
 * emitted as pipe-delimited table rows. Pages are separated by a
 * blank line.
 */
async function extractPdfLayout(
  buffer: Buffer
): Promise<{ text: string; hasTable: boolean }> {
  const pdfjsLib =
    await import(
      "pdfjs-dist/legacy/build/pdf.mjs"
    )

  const loadingTask =
    pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
    })

  const pages: string[] = []
  let hasTable = false

  try {
    // Inside the try: a corrupt PDF rejects here and must still be destroyed.
    const pdf =
      await loadingTask.promise

    const pageLimit =
      Math.min(pdf.numPages, PDF_LAYOUT_MAX_PAGES)

    for (let n = 1; n <= pageLimit; n++) {
      const page = await pdf.getPage(n)

      try {
        const content =
          await page.getTextContent()

        const items: PositionedText[] = []

        for (const raw of content.items as any[]) {
          if (
            typeof raw?.str !== "string" ||
            !Array.isArray(raw.transform)
          ) {
            continue
          }

          items.push({
            str: raw.str,
            x: raw.transform[4],
            y: raw.transform[5],
            width: Number(raw.width) || 0,
            height: Math.abs(
              Number(raw.height) || raw.transform[3] || 0
            ),
          })
        }

        const result =
          rowsToText(groupItemsIntoRows(items))

        if (result.hasTable) hasTable = true
        if (result.text) pages.push(result.text)
      } finally {
        page.cleanup()
      }
    }
  } finally {
    await loadingTask.destroy().catch(() => {})
  }

  return { text: pages.join("\n\n"), hasTable }
}

/**
 * Average letters/digits per page below which a PDF is treated as scanned
 * (e.g. a scanned PDF whose only text layer is a cover page or a stamp).
 */
export const MIN_USEFUL_CHARS_PER_PAGE = 200

/**
 * Check whether extracted text is actually useful. With `pageCount`, the
 * text must also average at least MIN_USEFUL_CHARS_PER_PAGE letters/digits
 * per page.
 */
export function hasUsefulText(
  text: string,
  pageCount?: number
): boolean {
  const clean =
    cleanExtractedText(text)

  if (
    clean.length < 80
  ) {
    return false
  }

  const meaningful =
    clean.replace(
      /[^\p{L}\p{N}]/gu,
      ""
    )

  if (meaningful.length < 50) {
    return false
  }

  if (pageCount && pageCount > 0) {
    return meaningful.length / pageCount >= MIN_USEFUL_CHARS_PER_PAGE
  }

  return true
}

/** Max time for one Tesseract page (tesseract.js has no timeout of its own). */
const OCR_PAGE_TIMEOUT_MS = envMs("OCR_PAGE_TIMEOUT_MS", 90_000)

/** Total OCR time budget per document; remaining pages are skipped. */
const OCR_TOTAL_TIMEOUT_MS = envMs("OCR_TOTAL_TIMEOUT_MS", 6 * 60_000)

/** Largest rendered page edge (pixels) for OCR. */
const OCR_MAX_RENDER_PX = 3000

/** Preferred render scale (more detail for OCR). */
const OCR_RENDER_SCALE = 2

/**
 * Render scale for a page of `width` x `height` (at scale 1): the preferred
 * scale, reduced so neither edge exceeds `maxPx`. Always positive.
 */
export function ocrRenderScale(
  width: number,
  height: number,
  preferred = OCR_RENDER_SCALE,
  maxPx = OCR_MAX_RENDER_PX
): number {
  let scale = preferred

  if (Number.isFinite(width) && width > 0) {
    scale = Math.min(scale, maxPx / width)
  }

  if (Number.isFinite(height) && height > 0) {
    scale = Math.min(scale, maxPx / height)
  }

  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

/** Canvas size for a viewport: at least 1px, at most `maxPx` per edge. */
export function canvasSize(
  value: number,
  maxPx = OCR_MAX_RENDER_PX
): number {
  const size = Math.ceil(Number.isFinite(value) ? value : 1)
  return Math.min(maxPx, Math.max(1, size))
}

/**
 * Lazily-created Tesseract worker shared across all pages of one
 * document (creating a worker per page is slow and memory hungry).
 */
class OcrSession {
  private worker: any = null

  async recognize(buffer: Buffer): Promise<string> {
    if (!this.worker) {
      const { createWorker } = await import("tesseract.js")
      const starting = createWorker("eng")
      this.worker = await withTimeout(
        starting,
        OCR_PAGE_TIMEOUT_MS,
        "Tesseract worker start timed out",
        // Don't leak the worker if it starts after we gave up on it.
        () => {
          starting.then((w: any) => w.terminate()).catch(() => {})
        }
      )
    }

    const worker = this.worker

    try {
      const result = await withTimeout(
        worker.recognize(buffer) as Promise<any>,
        OCR_PAGE_TIMEOUT_MS,
        `Tesseract timed out after ${OCR_PAGE_TIMEOUT_MS}ms`
      )
      return result?.data?.text ?? ""
    } catch (err) {
      // A timed-out / crashed worker can't be reused: kill it; the next
      // page starts a fresh one.
      if (this.worker === worker) await this.terminate()
      throw err
    }
  }

  async terminate(): Promise<void> {
    if (!this.worker) return
    const worker = this.worker
    this.worker = null
    await worker.terminate().catch(() => {})
  }
}

/**
 * OCR a scanned PDF page-by-page.
 *
 * Each page is rendered to PNG and then
 * passed through the existing image OCR.
 * Only the first OCR_MAX_PAGES pages are processed, within a total time
 * budget (OCR_TOTAL_TIMEOUT_MS). Throws when every attempted page failed
 * (OCR engines down), so the document is marked FAILED rather than empty.
 */
async function extractPdfWithOcr(
  buffer: Buffer,
  options: ExtractOptions = {}
): Promise<string> {
  const pdfjsLib =
    await import(
      "pdfjs-dist/legacy/build/pdf.mjs"
    )

  const loadingTask =
    pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
    })

  const pageTexts: string[] = []
  const ocr = new OcrSession()
  const started = Date.now()

  let attempted = 0
  let failed = 0
  let lastError = ""

  try {
    // Inside the try so loadingTask.destroy() always runs.
    const pdf =
      await loadingTask.promise

    const pageLimit = Math.max(
      1,
      Math.min(pdf.numPages, env.ocrMaxPages)
    )

    console.log(
      `[extract:pdf-ocr] rendering ${pageLimit} of ${pdf.numPages} pages`
    )

    if (pageLimit < pdf.numPages) {
      console.warn(
        `[extract:pdf-ocr] OCR limited to first ${pageLimit} pages (OCR_MAX_PAGES)`
      )
    }

    /*
     * Load canvas once instead of once per page.
     */
    const canvasModule =
      await import("canvas")

    for (
      let pageNumber = 1;
      pageNumber <= pageLimit;
      pageNumber++
    ) {
      if (options.signal?.aborted) {
        throw new ExtractionError("OCR cancelled (job time limit reached)")
      }

      if (Date.now() - started > OCR_TOTAL_TIMEOUT_MS) {
        console.warn(
          `[extract:pdf-ocr] OCR time budget (${OCR_TOTAL_TIMEOUT_MS}ms) used up; skipping pages ${pageNumber}-${pageLimit}`
        )
        break
      }

      let page: any = null
      let canvas: any = null
      attempted++

      try {
        page =
          await pdf.getPage(
            pageNumber
          )

        /*
         * Higher scale gives OCR more detail, but huge pages (posters,
         * drawings) are capped so the canvas stays a sane size.
         */
        const base =
          page.getViewport({ scale: 1 })

        const viewport =
          page.getViewport({
            scale: ocrRenderScale(base.width, base.height),
          })

        canvas =
          canvasModule.createCanvas(
            canvasSize(viewport.width),
            canvasSize(viewport.height)
          )

        const context =
          canvas.getContext("2d")

        /*
         * pdfjs-dist version currently
         * installed in your project requires
         * the "canvas" property as well.
         */
        const renderContext: any = {
          canvasContext: context,
          viewport,
          canvas,
        }

        await page.render(
          renderContext
        ).promise

        const imageBuffer =
          canvas.toBuffer(
            "image/png"
          )

        // Release the pixel buffer before the (slow) OCR call.
        canvas.width = 0
        canvas.height = 0
        canvas = null

        const pageText =
          await extractFromImage(
            imageBuffer,
            "image/png",
            ocr
          )

        const cleanPageText =
          cleanExtractedText(
            pageText
          )

        if (
          cleanPageText
        ) {
          pageTexts.push(
            `Page ${pageNumber}\n${cleanPageText}`
          )
        }

        console.log(
          `[extract:pdf-ocr] page ${pageNumber}/${pdf.numPages}: ${cleanPageText.length} chars`
        )
      } catch (err) {
        failed++
        lastError = (err as Error)?.message ?? String(err)

        console.error(
          `[extract:pdf-ocr] page ${pageNumber} failed:`,
          lastError
        )
      } finally {
        if (canvas) {
          canvas.width = 0
          canvas.height = 0
        }
        // Free page resources before rendering the next one.
        page?.cleanup?.()
      }
    }
  } finally {
    await ocr.terminate()
    // Releases the document and its worker resources.
    await loadingTask.destroy().catch(() => {})
  }

  if (attempted > 0 && failed === attempted) {
    throw new ExtractionError(
      `OCR failed for all ${attempted} page(s): ${lastError}`.slice(0, 500)
    )
  }

  if (failed > 0) {
    console.warn(
      `[extract:pdf-ocr] ${failed}/${attempted} page(s) could not be read`
    )
  }

  return cleanExtractedText(
    pageTexts.join(
      "\n\n"
    )
  )
}

/** OLE2 compound file signature used by legacy .doc / .xls / .ppt. */
function isOleCompoundFile(buffer: Buffer): boolean {
  return (
    buffer.length >= 8 &&
    buffer.readUInt32BE(0) === 0xd0cf11e0 &&
    buffer.readUInt32BE(4) === 0xa1b11ae1
  )
}

/**
 * Extract text from a legacy Word 97-2003 (.doc) file.
 */
async function extractFromLegacyDoc(
  buffer: Buffer
): Promise<string> {
  const { default: WordExtractor } =
    await import("word-extractor")

  const doc =
    await new WordExtractor().extract(buffer)

  return cleanExtractedText(
    [
      doc.getHeaders({ includeFooters: true }),
      doc.getBody(),
      doc.getTextboxes({
        includeHeadersAndFooters: false,
        includeBody: true,
      }),
      doc.getFootnotes(),
      doc.getEndnotes(),
    ]
      .filter((part) => part?.trim())
      .join("\n\n")
  )
}

/**
 * Extract text from PowerPoint (.pptx): every slide's text runs in
 * slide order, followed by that slide's speaker notes.
 */
async function extractFromPptx(
  buffer: Buffer
): Promise<string> {
  const { default: JSZip } =
    await import("jszip")

  const zip =
    await JSZip.loadAsync(buffer)

  const slideNumber = (path: string) =>
    Number(path.match(/(\d+)\.xml$/)?.[1] ?? 0)

  const slidePaths = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort((a, b) => slideNumber(a) - slideNumber(b))

  const textOf = (xml: string) =>
    xml
      .split(/<\/a:p>/)
      .map((para) =>
        [...para.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
          .map((m) => decodeXmlEntities(m[1]))
          .join("")
      )
      .filter((line) => line.trim())
      .join("\n")

  const parts: string[] = []

  for (const path of slidePaths) {
    const n = slideNumber(path)
    const slideXml =
      await zip.file(path)?.async("string")

    const notesXml = await zip
      .file(`ppt/notesSlides/notesSlide${n}.xml`)
      ?.async("string")

    const slideText = slideXml ? textOf(slideXml) : ""
    const notesText = notesXml ? textOf(notesXml) : ""

    if (slideText || notesText) {
      parts.push(
        [
          `Slide ${n}`,
          slideText,
          notesText ? `Notes: ${notesText}` : "",
        ]
          .filter(Boolean)
          .join("\n")
      )
    }
  }

  return cleanExtractedText(parts.join("\n\n"))
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) =>
      String.fromCodePoint(parseInt(h, 16))
    )
    .replace(/&amp;/g, "&")
}

/**
 * Extract text from DOCX.
 */
async function extractFromDocx(
  buffer: Buffer
): Promise<string> {
  const mammoth =
    await import("mammoth")

  /*
   * Convert to HTML first so tables can be rendered as
   * "cell | cell | cell" rows. Fall back to raw text.
   */
  try {
    const html =
      await mammoth.convertToHtml({ buffer })

    const text =
      htmlToTextWithTables(html.value ?? "")

    if (text.trim()) {
      return cleanExtractedText(text)
    }
  } catch (err) {
    console.warn(
      "[extract:docx] HTML conversion failed, using raw text:",
      (err as Error).message
    )
  }

  const result =
    await mammoth.extractRawText({
      buffer,
    })

  return cleanExtractedText(
    result.value ?? ""
  )
}

/**
 * Extract text from XLSX.
 *
 * Every worksheet is included.
 */
async function extractFromXlsx(
  buffer: Buffer
): Promise<string> {
  const XLSX =
    await import("xlsx")

  const workbook =
    XLSX.read(buffer, {
      type: "buffer",
      cellDates: true,
    })

  const sheets: string[] = []

  for (
    const sheetName of
    workbook.SheetNames
  ) {
    const sheet =
      workbook.Sheets[
        sheetName
      ]

    if (!sheet) {
      continue
    }

    /*
     * Keep header context on every data row:
     * "Sheet: X | Product: Y | Rate: Z".
     */
    const rows =
      XLSX.utils.sheet_to_json<unknown[]>(
        sheet,
        {
          header: 1,
          blankrows: false,
          defval: "",
          raw: false,
        }
      )

    const text =
      sheetRowsToText(
        sheetName,
        rows
      )

    if (
      text.trim()
    ) {
      sheets.push(text)
    }
  }

  return cleanExtractedText(
    sheets.join(
      "\n\n"
    )
  )
}

/**
 * Extract text from an image.
 *
 * Gemini Vision is preferred.
 * Tesseract is the fallback.
 */
async function extractFromImage(
  buffer: Buffer,
  mimeType: string,
  /** Shared OCR worker (PDF OCR); a one-off worker is used when omitted. */
  sharedOcr?: OcrSession
): Promise<string> {
  const provider =
    getAIProvider()

  /** Vision answered (possibly "no text"): an empty result is then genuine. */
  let visionAnswered = false
  let visionError = ""

  /*
   * 1. Gemini Vision
   */
  if (
    env.ai.provider ===
      "gemini" &&
    env.ai.geminiApiKey &&
    provider.vision
  ) {
    try {
      const base64 =
        buffer.toString(
          "base64"
        )

      const text =
        await provider.vision(
          base64,
          mimeType ||
            "image/png"
        )

      if (
        text?.trim()
      ) {
        const clean =
          cleanExtractedText(
            text
          )

        console.log(
          `[extract:image] Gemini Vision read ${clean.length} chars`
        )

        return clean
      }

      visionAnswered = true

      console.log(
        "[extract:image] Gemini Vision returned no text - trying Tesseract"
      )
    } catch (err) {
      visionError = (err as Error)?.message ?? String(err)

      console.error(
        "[extract:image] Gemini Vision failed:",
        visionError
      )
    }
  }

  /*
   * 2. Tesseract fallback
   */
  const ocr = sharedOcr ?? new OcrSession()

  try {
    const text =
      cleanExtractedText(
        await ocr.recognize(buffer)
      )

    console.log(
      `[extract:image] Tesseract read ${text.length} chars`
    )

    return text
  } catch (err) {
    const tesseractError = (err as Error)?.message ?? String(err)

    console.error(
      "[extract:image] Tesseract failed:",
      tesseractError
    )

    // Vision saw no text: trust that. Otherwise nothing could read the
    // image — a failure, not an empty document.
    if (visionAnswered) return ""

    throw new ExtractionError(
      `Image OCR failed (${visionError ? `Vision: ${visionError}; ` : ""}Tesseract: ${tesseractError})`.slice(0, 500)
    )
  } finally {
    // Only terminate workers we created here; shared ones are owned by the caller.
    if (!sharedOcr) await ocr.terminate()
  }
}

/**
 * Clean extracted text.
 *
 * We preserve useful line breaks because
 * they can help with:
 *
 * - reports
 * - certificates
 * - tables
 * - addresses
 * - lists
 */
function cleanExtractedText(
  text: string
): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(
      /[ \t]+/g,
      " "
    )
    .replace(
      /\n[ \t]+/g,
      "\n"
    )
    .replace(
      /[ \t]+\n/g,
      "\n"
    )
    .replace(
      /\n{3,}/g,
      "\n\n"
    )
    .trim()
}

/**
 * Split extracted text into overlapping
 * chunks for embedding.
 *
 * Default:
 *   1000 characters
 *   150 character overlap
 */
export function chunkText(
  text: string,
  size = 1000,
  overlap = 150
): string[] {
  const clean =
    cleanExtractedText(
      text
    )

  if (!clean) {
    return []
  }

  if (
    size <= 0 ||
    overlap < 0 ||
    overlap >= size
  ) {
    throw new Error(
      "Invalid chunk size/overlap"
    )
  }

  const chunks: string[] = []

  let start = 0

  while (
    start < clean.length
  ) {
    let end = Math.min(
      start + size,
      clean.length
    )

    /*
     * Try to finish around a natural
     * sentence/line/word boundary.
     */
    if (
      end < clean.length
    ) {
      const newline =
        clean.lastIndexOf(
          "\n",
          end
        )

      const sentence =
        Math.max(
          clean.lastIndexOf(
            ". ",
            end
          ),
          clean.lastIndexOf(
            "? ",
            end
          ),
          clean.lastIndexOf(
            "! ",
            end
          )
        )

      const space =
        clean.lastIndexOf(
          " ",
          end
        )

      const boundary =
        Math.max(
          newline,
          sentence,
          space
        )

      if (
        boundary >
        start +
          Math.floor(
            size * 0.65
          )
      ) {
        end = boundary
      }

      /*
       * Never cut a table row in half: if the cut lands inside a
       * "a | b | c" line, end the chunk at the start of that line.
       */
      const lineStart =
        clean.lastIndexOf("\n", end - 1) + 1

      const lineEndIdx =
        clean.indexOf("\n", end)

      const line =
        clean.slice(
          lineStart,
          lineEndIdx === -1 ? clean.length : lineEndIdx
        )

      if (
        end > lineStart &&
        isTableLine(line) &&
        lineStart > start + Math.floor(size * 0.3)
      ) {
        end = lineStart
      }
    }

    const chunk =
      clean
        .slice(
          start,
          end
        )
        .trim()

    if (chunk) {
      chunks.push(
        chunk
      )
    }

    if (
      end >=
      clean.length
    ) {
      break
    }

    let nextStart = Math.max(
      0,
      end - overlap
    )

    /*
     * Start the overlap at the beginning of a table row rather
     * than in the middle of one.
     */
    const overlapLineStart =
      clean.lastIndexOf("\n", nextStart - 1) + 1

    const overlapLineEnd =
      clean.indexOf("\n", nextStart)

    if (
      overlapLineStart > start &&
      overlapLineStart < end &&
      isTableLine(
        clean.slice(
          overlapLineStart,
          overlapLineEnd === -1 ? clean.length : overlapLineEnd
        )
      )
    ) {
      nextStart = overlapLineStart
    }

    start = nextStart
  }

  return chunks
}