/**
 * Naming helpers for ZIP downloads. Pure functions (no I/O) so they can be
 * unit-tested; see test/zip-names.test.ts.
 */

/** Strip characters that are unsafe in a path segment on Windows/macOS/Linux. */
function sanitizeSegment(value: string): string {
  const cleaned = value
    .replace(/\\/g, "/")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "")

  return cleaned || "document"
}

/**
 * Creates a safe ZIP entry path, preserves folder structure,
 * and de-duplicates collisions as "name (2).pdf", "name (3).pdf", …
 *
 * `usedNames` is shared across one archive and is updated in place.
 */
export function safeZipEntryName(
  folderPath: string,
  fileName: string,
  usedNames: Set<string>,
): string {
  const folders = folderPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map(sanitizeSegment)

  // Use only the filename, never a path supplied as part of fileName.
  const originalFileName =
    fileName.replace(/\\/g, "/").split("/").pop() || "document"

  const safeFileName = sanitizeSegment(originalFileName)
  const dotIndex = safeFileName.lastIndexOf(".")

  const stem =
    dotIndex > 0 ? safeFileName.slice(0, dotIndex) : safeFileName

  const extension =
    dotIndex > 0 ? safeFileName.slice(dotIndex) : ""

  let candidate = [...folders, safeFileName].join("/")
  let counter = 2

  // ZIP entry paths are checked case-insensitively to avoid
  // duplicate paths on case-insensitive operating systems.
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = [
      ...folders,
      `${stem} (${counter})${extension}`,
    ].join("/")

    counter += 1
  }

  usedNames.add(candidate.toLowerCase())

  return candidate
}

/**
 * The name a document is shown under in the app (its title), with the
 * stored file's extension added when the title doesn't already have it.
 *   ("Bitumen VG-30 TDS", "upload_123.pdf") → "Bitumen VG-30 TDS.pdf"
 *   ("Price list.xlsx",   "x.xlsx")         → "Price list.xlsx"
 */
export function displayFileName(title: string, fileName: string): string {
  const base = fileName.replace(/\\/g, "/").split("/").pop() ?? ""
  const dot = base.lastIndexOf(".")
  const extension = dot > 0 ? base.slice(dot) : ""

  // Titles like "Bitumen 60/70 TDS" must not become ZIP sub-folders.
  const name = title.trim().replace(/[\\/]+/g, "-") || base || "document"

  if (
    extension &&
    !name.toLowerCase().endsWith(extension.toLowerCase())
  ) {
    return `${name}${extension}`
  }

  return name
}

/**
 * ZIP filename, dated in India time:
 *   no label            → "Makphalt-Documents-2026-12-15.zip" (a hand-picked selection)
 *   label "Bitumen VG"  → "Makphalt-Bitumen VG-2026-12-15.zip" (category / folder)
 */
export function zipArchiveName(label?: string, now = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now)

  const safeLabel = (label ?? "")
    .replace(/[\\/]+/g, "-")
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 80)

  return `Makphalt-${safeLabel || "Documents"}-${date}.zip`
}

/**
 * Content-Disposition for a download. Includes an ASCII fallback plus the
 * RFC 5987 UTF-8 form, so names in any language survive.
 */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

/** Human-readable byte size for error messages and the manifest. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

export interface ManifestInput {
  createdAt: Date
  requested: number
  included: { entryName: string }[]
  skipped: { name: string; reason: string }[]
}

/** Contents of _manifest.txt, added only when something was skipped. */
export function buildManifest(input: ManifestInput): string {
  const lines = [
    "Makphalt DMS - ZIP download",
    `Created: ${input.createdAt.toISOString()}`,
    `Files included: ${input.included.length} of ${input.requested}`,
    "",
    "Skipped (not included in this ZIP):",
    ...input.skipped.map((s) => `  - ${s.name}: ${s.reason}`),
    "",
    "Included:",
    ...input.included.map((i) => `  - ${i.entryName}`),
    "",
  ]

  // CRLF so Notepad on older Windows shows line breaks.
  return lines.join("\r\n")
}
