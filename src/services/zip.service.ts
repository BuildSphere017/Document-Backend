import crypto from "node:crypto"
import { once } from "node:events"
import type { Readable } from "node:stream"
import type { Response } from "express"
import type { Prisma, Role } from "@prisma/client"
// archiver 8 is ESM-only and exports format classes, not the old
// archiver("zip") factory.
import { ZipArchive } from "archiver"

import { prisma } from "../config/prisma.js"
import { env } from "../config/env.js"
import { storage } from "../storage/supabase.storage.js"
import { ApiError } from "../utils/ApiError.js"
import {
  attachmentDisposition,
  buildManifest,
  displayFileName,
  formatBytes,
  safeZipEntryName,
  zipArchiveName,
} from "../utils/zipNames.js"
import type { DownloadZipInput } from "../validation/document.validation.js"
import { visibleCategoryIds, visibleDocumentWhere } from "./access.js"
import { activityService } from "./activity.service.js"
import { buildDocumentWhere } from "./document.service.js"

/**
 * "Download as ZIP".
 *
 * Two ways in:
 *  1. POST /documents/download-zip — resolve and stream in one request
 *     (scripts / API clients; the browser would have to hold the whole
 *     ZIP in memory to save it).
 *  2. POST /documents/download-zip/prepare, then GET the returned
 *     single-use link — what the web app uses. The browser downloads the
 *     link natively, straight to disk with its own progress bar, and the
 *     link can point at the API origin directly, skipping the web host's
 *     proxy (and its time limits) for long downloads.
 *
 * All validation, permission and size checks happen while resolving the
 * selection, before any byte of the ZIP is sent, so they come back as
 * normal JSON errors.
 */

const MANIFEST_NAME = "_manifest.txt"

export interface ZipActor {
  id: string
  role: Role
  fullName: string
}

export interface ZipEntry {
  id: string
  storagePath: string
  size: number
  displayName: string
  /** Folder path inside the ZIP ("" = top level). */
  folderPath: string
}

export interface ZipSelection {
  mode: "selection" | "filter"
  requested: number
  totalBytes: number
  archiveName: string
  documents: ZipEntry[]
  skipped: { name: string; reason: string }[]
}

/* ------------------------------------------------------------------ */
/* Resolving a request                                                 */
/* ------------------------------------------------------------------ */

/**
 * Every active folder under `rootId` (inclusive), with each one's path
 * relative to the root: root → "", child → "Child", grandchild → "Child/Sub".
 */
async function folderSubtree(rootId: string) {
  const folders = await prisma.folder.findMany({
    where: { deletedAt: null },
    select: { id: true, name: true, parentId: true },
  })

  const root = folders.find((f) => f.id === rootId)
  if (!root) throw ApiError.notFound("Folder not found")

  const children = new Map<string, typeof folders>()
  for (const f of folders) {
    if (!f.parentId) continue
    const list = children.get(f.parentId) ?? []
    list.push(f)
    children.set(f.parentId, list)
  }

  const paths = new Map<string, string>([[root.id, ""]])
  const queue = [root.id]

  while (queue.length) {
    const id = queue.shift()!
    const parentPath = paths.get(id)!
    for (const child of children.get(id) ?? []) {
      if (paths.has(child.id)) continue // guards against cycles
      paths.set(
        child.id,
        parentPath ? `${parentPath}/${child.name}` : child.name,
      )
      queue.push(child.id)
    }
  }

  return { rootName: root.name, paths }
}

/** Name for the ZIP: the folder or category for filter downloads. */
async function archiveLabel(
  filter: NonNullable<DownloadZipInput["filter"]>,
  folderName?: string,
): Promise<string | undefined> {
  if (filter.folderId) {
    if (folderName) return folderName
    const folder = await prisma.folder.findFirst({
      where: { id: filter.folderId, deletedAt: null },
      select: { name: true },
    })
    return folder?.name
  }

  if (filter.categoryId) {
    const category = await prisma.category.findUnique({
      where: { id: filter.categoryId },
      select: { name: true },
    })
    return category?.name
  }

  return undefined
}

/**
 * Resolve a ZIP request into the documents to include.
 *
 * Applies the same visibility rule as every other document read
 * (visibleCategoryIds). Requested IDs that are missing, deleted or not
 * visible go into `skipped` with one generic reason, so the response
 * never reveals whether a hidden document exists.
 *
 * Throws 413 when over ZIP_MAX_FILES / ZIP_MAX_TOTAL_MB.
 */
export async function resolveZipSelection(
  actor: ZipActor,
  input: DownloadZipInput,
): Promise<ZipSelection> {
  const allowed = await visibleCategoryIds(actor.id, actor.role)
  const maxFiles = env.zipMaxFiles
  const maxBytes = env.zipMaxTotalMb * 1024 * 1024

  const select = {
    id: true,
    title: true,
    fileName: true,
    storagePath: true,
    size: true,
    folderId: true,
  } satisfies Prisma.DocumentSelect

  const orderBy: Prisma.DocumentOrderByWithRelationInput[] = [
    { title: "asc" },
    { createdAt: "asc" },
    { id: "asc" },
  ]

  const tooMany = (count: number) =>
    new ApiError(
      413,
      `That's ${count.toLocaleString("en-IN")} documents — a ZIP can hold at most ${maxFiles}. Narrow the selection and try again.`,
    )

  let rows: Prisma.DocumentGetPayload<{ select: typeof select }>[]
  let requested: number
  let folderPaths: Map<string, string> | null = null
  let folderName: string | undefined
  const skipped: ZipSelection["skipped"] = []

  if (input.documentIds) {
    const ids = [...new Set(input.documentIds)]
    if (ids.length > maxFiles) throw tooMany(ids.length)

    rows = await prisma.document.findMany({
      where: {
        AND: [
          { id: { in: ids }, deletedAt: null },
          visibleDocumentWhere(allowed),
        ],
      },
      select,
      orderBy,
    })

    requested = ids.length

    const found = new Set(rows.map((d) => d.id))
    for (const id of ids) {
      if (!found.has(id)) {
        skipped.push({
          name: `Document ${id}`,
          reason: "not found, deleted, or you no longer have access",
        })
      }
    }
  } else {
    const filter = input.filter ?? {}
    let where: Prisma.DocumentWhereInput

    if (filter.folderId && filter.includeSubfolders) {
      const tree = await folderSubtree(filter.folderId)
      folderPaths = tree.paths
      folderName = tree.rootName
      where = {
        AND: [
          buildDocumentWhere(allowed, { ...filter, folderId: undefined }),
          { folderId: { in: [...tree.paths.keys()] } },
        ],
      }
    } else {
      where = buildDocumentWhere(allowed, filter)
    }

    // Read one past the limit so an oversized request is rejected
    // without loading the whole library.
    rows = await prisma.document.findMany({
      where,
      select,
      orderBy,
      take: maxFiles + 1,
    })

    if (rows.length > maxFiles) {
      throw tooMany(await prisma.document.count({ where }))
    }

    requested = rows.length
  }

  if (rows.length === 0) {
    throw ApiError.notFound("No documents available to download")
  }

  const totalBytes = rows.reduce((sum, d) => sum + Number(d.size), 0)

  if (totalBytes > maxBytes) {
    throw new ApiError(
      413,
      `The selected files total ${formatBytes(totalBytes)} — a ZIP can be at most ${formatBytes(maxBytes)}. Select fewer documents and try again.`,
    )
  }

  // Name only after access is settled, so a hidden category's or
  // folder's name is never echoed back.
  const label = input.filter
    ? await archiveLabel(input.filter, folderName)
    : undefined

  return {
    mode: input.documentIds ? "selection" : "filter",
    requested,
    totalBytes,
    archiveName: zipArchiveName(label),
    documents: rows.map((d) => ({
      id: d.id,
      storagePath: d.storagePath,
      size: Number(d.size),
      displayName: displayFileName(d.title, d.fileName),
      folderPath: (d.folderId && folderPaths?.get(d.folderId)) || "",
    })),
    skipped,
  }
}

/* ------------------------------------------------------------------ */
/* Single-use download links                                           */
/* ------------------------------------------------------------------ */

const TICKET_TTL_MS = 2 * 60 * 1000
const MAX_OPEN_TICKETS = 1000

interface ZipTicket {
  actor: ZipActor
  selection: ZipSelection
  expiresAt: number
}

/**
 * In-process store: fine for one API instance (current Render setup).
 * Running several instances would need a shared store (e.g. a DB table).
 */
const tickets = new Map<string, ZipTicket>()

function sweepTickets(now = Date.now()) {
  for (const [token, t] of tickets) {
    if (t.expiresAt <= now) tickets.delete(token)
  }
}

/** Store a resolved selection behind a random, short-lived, single-use token. */
export function createZipTicket(actor: ZipActor, selection: ZipSelection) {
  sweepTickets()

  if (tickets.size >= MAX_OPEN_TICKETS) {
    throw new ApiError(503, "The server is busy preparing downloads. Try again in a minute.")
  }

  const token = crypto.randomBytes(32).toString("base64url")
  const expiresAt = Date.now() + TICKET_TTL_MS
  tickets.set(token, { actor, selection, expiresAt })

  const path = `/documents/download-zip/${token}`

  return {
    token,
    expiresAt: new Date(expiresAt).toISOString(),
    // Absolute (straight to the API origin) when its public URL is known;
    // otherwise relative to the client's API base URL.
    url: env.publicApiUrl ? `${env.publicApiUrl}/api${path}` : path,
  }
}

/** Take a ticket out of the store. Returns null if unknown, used or expired. */
export function redeemZipTicket(token: string): ZipTicket | null {
  sweepTickets()
  const ticket = tickets.get(token)
  if (!ticket) return null
  tickets.delete(token)
  return ticket
}

/** Test helper. */
export function _clearZipTickets() {
  tickets.clear()
}

/* ------------------------------------------------------------------ */
/* Streaming                                                           */
/* ------------------------------------------------------------------ */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Read a small file completely, retrying once. */
async function readWithRetry(path: string): Promise<Buffer> {
  try {
    return await storage.downloadBuffer(path)
  } catch {
    await sleep(500)
    return storage.downloadBuffer(path)
  }
}

/**
 * Stream `selection` into `res` as a ZIP, one file at a time.
 *
 * Files up to ZIP_BUFFER_MAX_MB (every normal upload) are read fully, with
 * a retry, before being added, so a storage failure just skips that file
 * and lists it in _manifest.txt. Larger files are streamed; if one fails
 * part-way the connection is cut, so the browser reports a failed
 * download instead of saving a ZIP with a truncated file inside.
 */
export async function streamZip(
  res: Response,
  selection: ZipSelection,
  actor: ZipActor,
  ip?: string,
) {
  const bufferLimit = env.zipBufferMaxMb * 1024 * 1024

  const archive = new ZipArchive({
    // PDFs are already compressed; a low level keeps CPU use down.
    zlib: { level: 1 },
  })

  // Stop fetching from storage as soon as the browser goes away.
  let current: Readable | null = null
  let clientGone = false
  const clientClosed = new Promise<never>((_, reject) => {
    res.once("close", () => {
      if (res.writableFinished) return
      clientGone = true
      current?.destroy()
      archive.abort()
      reject(new Error("Client closed the connection"))
    })
  })
  clientClosed.catch(() => {})

  archive.on("warning", (err) => {
    console.warn("[zip] warning", err.code, err.message)
  })

  archive.on("error", (err) => {
    if (!res.destroyed) res.destroy(err)
  })

  res.setHeader("Content-Type", "application/zip")
  res.setHeader(
    "Content-Disposition",
    attachmentDisposition(selection.archiveName),
  )
  // Lets fetch/XHR clients read the filename when cross-origin.
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition")
  res.setHeader("Cache-Control", "no-store")

  archive.pipe(res)

  const usedNames = new Set<string>([MANIFEST_NAME.toLowerCase()])
  const included: { id: string; entryName: string }[] = []
  const skipped = [...selection.skipped]

  const skip = (doc: ZipEntry, err: unknown) => {
    console.warn("[zip] skipped unreadable file", {
      documentId: doc.id,
      message: (err as Error)?.message,
    })
    skipped.push({
      name: doc.displayName,
      reason: "file is missing or could not be read from storage",
    })
  }

  try {
    for (const doc of selection.documents) {
      if (clientGone) return

      let source: Buffer | Readable
      try {
        source =
          doc.size <= bufferLimit
            ? await readWithRetry(doc.storagePath)
            : (current = await storage.downloadStream(doc.storagePath))
      } catch (err) {
        skip(doc, err)
        continue
      }

      if (clientGone) {
        current?.destroy()
        return
      }

      const entryName = safeZipEntryName(
        doc.folderPath,
        doc.displayName,
        usedNames,
      )

      // One file at a time: wait for this entry to be fully written
      // before reading the next file.
      const entryWritten = once(archive, "entry")
      // archiver does not forward a source stream's error, so without
      // this a file failing mid-transfer would stall the ZIP forever.
      const sourceFailed = Buffer.isBuffer(source)
        ? null
        : new Promise<never>((_, reject) => source.once("error", reject))
      sourceFailed?.catch(() => {})

      archive.append(source, { name: entryName })
      await Promise.race(
        sourceFailed
          ? [entryWritten, clientClosed, sourceFailed]
          : [entryWritten, clientClosed],
      )

      current = null
      included.push({ id: doc.id, entryName })
    }

    if (skipped.length) {
      archive.append(
        buildManifest({
          createdAt: new Date(),
          requested: selection.requested,
          included,
          skipped,
        }),
        { name: MANIFEST_NAME },
      )
    }

    await archive.finalize()
  } catch (error) {
    // Headers (and probably ZIP bytes) are already out, so a JSON error
    // is no longer possible: cut the connection.
    if (!clientGone) {
      console.error("[zip] archive failed", (error as Error)?.message)
    }
    current?.destroy()
    if (!res.destroyed) {
      res.destroy(error instanceof Error ? error : new Error(String(error)))
    }
    return
  }

  void recordZipDownload(
    actor,
    included.map((i) => i.id),
    {
      requested: selection.requested,
      skipped: skipped.length,
      mode: selection.mode,
    },
    ip,
  )
}

/** Count and log a finished ZIP download. Never throws. */
async function recordZipDownload(
  actor: ZipActor,
  includedIds: string[],
  meta: { requested: number; skipped: number; mode: ZipSelection["mode"] },
  ip?: string,
) {
  if (includedIds.length) {
    await prisma.document
      .updateMany({
        where: { id: { in: includedIds } },
        data: { downloadCount: { increment: 1 } },
      })
      .catch((err) =>
        console.error("[zip] failed to update download counts", err?.message),
      )
  }

  await activityService.log({
    action: "EXPORT",
    actorName: actor.fullName,
    userId: actor.id,
    targetType: "document-zip",
    targetTitle: `ZIP of ${includedIds.length} document${includedIds.length === 1 ? "" : "s"}`,
    meta: { ...meta, included: includedIds.length, documentIds: includedIds },
    ip,
  })
}
