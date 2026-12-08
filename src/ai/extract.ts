import type { FileType } from "@prisma/client"
import { getAIProvider } from "./ai.provider.js"
import { env } from "../config/env.js"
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
export async function extractText(
  buffer: Buffer,
  fileType: FileType,
  mimeType: string
): Promise<string> {
  try {
    if (fileType === "PDF") {
      return await extractFromPdf(buffer)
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
    console.error(
      `[extract] failed for ${fileType}:`,
      (err as Error).message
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
  buffer: Buffer
): Promise<string> {
  let parsedText = ""

  try {
    const pdfParse =
      (await import("pdf-parse")).default

    const data =
      await pdfParse(buffer)

    parsedText =
      cleanExtractedText(
        data.text ?? ""
      )

    console.log(
      `[extract:pdf] normal extraction: ${parsedText.length} chars, ${data.numpages ?? "?"} pages`
    )
  } catch (err) {
    console.error(
      "[extract:pdf] pdf-parse failed:",
      (err as Error).message
    )
  }

  /*
   * Normal text-based PDF.
   */
  if (
    hasUsefulText(parsedText)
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

  try {
    const ocrText =
      await extractPdfWithOcr(
        buffer
      )

    if (
      hasUsefulText(ocrText)
    ) {
      console.log(
        `[extract:pdf] OCR extracted ${ocrText.length} chars`
      )

      return ocrText
    }
  } catch (err) {
    console.error(
      "[extract:pdf] OCR failed:",
      (err as Error).message
    )
  }

  /*
   * Keep whatever normal extraction found.
   */
  return parsedText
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

  const pdf =
    await loadingTask.promise

  const pages: string[] = []
  let hasTable = false

  try {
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
 * Check whether extracted text is actually useful.
 */
function hasUsefulText(
  text: string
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

  return meaningful.length >= 50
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
      this.worker = await createWorker("eng")
    }

    const result = await this.worker.recognize(buffer)
    return result.data.text ?? ""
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
 * Only the first OCR_MAX_PAGES pages are processed.
 */
async function extractPdfWithOcr(
  buffer: Buffer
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

  const pageTexts: string[] = []

  /*
   * Load canvas once instead of once per page.
   */
  const canvasModule =
    await import("canvas")

  const ocr = new OcrSession()

  try {
  for (
    let pageNumber = 1;
    pageNumber <= pageLimit;
    pageNumber++
  ) {
    let page: any = null

    try {
      page =
        await pdf.getPage(
          pageNumber
        )

      /*
       * Higher scale gives OCR more detail.
       */
      const scale = 2

      const viewport =
        page.getViewport({
          scale,
        })

      const canvas =
        canvasModule.createCanvas(
          Math.ceil(
            viewport.width
          ),
          Math.ceil(
            viewport.height
          )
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
      console.error(
        `[extract:pdf-ocr] page ${pageNumber} failed:`,
        (err as Error).message
      )
    } finally {
      // Free page resources before rendering the next one.
      page?.cleanup?.()
    }
  }
  } finally {
    await ocr.terminate()
    // Releases the document and its worker resources.
    await loadingTask.destroy().catch(() => {})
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

      console.log(
        "[extract:image] Gemini Vision returned no text - trying Tesseract"
      )
    } catch (err) {
      console.error(
        "[extract:image] Gemini Vision failed:",
        (err as Error).message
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
    console.error(
      "[extract:image] Tesseract failed:",
      (err as Error).message
    )

    return ""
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