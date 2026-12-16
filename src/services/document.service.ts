
import crypto from "crypto"
import bcrypt from "bcryptjs"
import { prisma } from "../config/prisma.js"
import { storage } from "../storage/supabase.storage.js"
import { ApiError } from "../utils/ApiError.js"
import { resolveFileType } from "../utils/fileType.js"
import { activityService } from "./activity.service.js"
import { shareLinkFor } from "./share.service.js"
import { enqueueDocumentProcessing } from "../ai/pipeline.js"
import type { Prisma, Role } from "@prisma/client"
import {
  visibleCategoryIds,
  visibleDocumentWhere,
  canViewCategory,
} from "./access.js"
import type {
  UploadDocumentInput,
  ListDocumentsInput,
} from "../validation/document.validation.js"

/**
 * Fields returned to the client for a document card / list row.
 * Deliberately excludes extractedText, summary, storagePath and checksum,
 * which are large or internal and never shown in the UI.
 */
export const docCardSelect = {
  id: true,
  title: true,
  description: true,
  keyword: true,
  fileName: true,
  mimeType: true,
  fileType: true,
  size: true,
  thumbnailUrl: true,
  status: true,
  version: true,
  viewCount: true,
  downloadCount: true,
  isPinned: true,
  fields: true,
  docKind: true,
  partyName: true,
  referenceNumber: true,
  documentDate: true,
  amount: true,
  currency: true,
  categoryId: true,
  folderId: true,
  uploadedById: true,
  createdAt: true,
  updatedAt: true,
  category: true,
  uploadedBy: { select: { id: true, fullName: true } },
  tags: { select: { tag: true } },
} as const

/**
 * Throw if a referenced category / folder does not exist, or if the
 * uploader may not put documents into the category (before storing files).
 *
 * Upload permission for a category = the uploader can VIEW it (ADMIN /
 * MANAGER see all categories; others need a Permission row with canView).
 * The Permission.canUpload flag is not used: nothing in the app ever sets
 * it (category access only grants canView), so requiring it would lock
 * the CRM upload flow out. Uploading without a category stays allowed.
 */
async function assertTargetsExist(
  input: {
    categoryId?: string
    folderId?: string
  },
  allowed: string[] | null,
) {
  const [category, folder] = await Promise.all([
    input.categoryId
      ? prisma.category.findFirst({
          where: { id: input.categoryId, deletedAt: null },
          select: { id: true },
        })
      : Promise.resolve(true),
    input.folderId
      ? prisma.folder.findFirst({
          where: { id: input.folderId, deletedAt: null },
          select: { id: true },
        })
      : Promise.resolve(true),
  ])

  if (!category) throw ApiError.badRequest("Selected category does not exist")
  if (!folder) throw ApiError.badRequest("Selected folder does not exist")

  if (input.categoryId && !canViewCategory(allowed, input.categoryId)) {
    throw ApiError.forbidden(
      "You don't have permission to upload documents to this category",
    )
  }
}

/** Unique object path: <uploader>/<timestamp>-<random>-<safe name>. */
export function buildStoragePath(actorId: string, originalName: string): string {
  const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, "_")
  const suffix = crypto.randomBytes(4).toString("hex")
  return `${actorId}/${Date.now()}-${suffix}-${safeName}`
}

/** Best-effort removal of an uploaded object whose DB write failed. */
async function discardUploadedObject(storagePath: string) {
  await storage.remove([storagePath]).catch((err) => {
    console.error(
      `[storage] could not remove orphaned object ${storagePath}:`,
      (err as Error)?.message ?? err,
    )
  })
}

/** Log and swallow a failed non-essential side effect (counters, notifications). */
function logSideEffectError(what: string) {
  return (err: unknown) => {
    console.error(`[documents] ${what} failed:`, (err as Error)?.message ?? err)
  }
}

/**
 * Who may replace an existing document's file through a same-name upload:
 * an ADMIN, or the user who originally uploaded the document.
 */
export function canUploadNewVersion(
  actor: { id: string; role: Role },
  doc: { uploadedById: string },
): boolean {
  return actor.role === "ADMIN" || doc.uploadedById === actor.id
}

function versionConflictMessage(title: string): string {
  return `A document named "${title}" already exists. Rename the file or ask an admin to upload a new version.`
}

/**
 * storageUsed accounting rule: a user's counter is the total size of the
 * CURRENT files of the active documents they own (document.uploadedById).
 * Archived versions are history and are not counted. So:
 *  - new document: owner (= uploader) += size
 *  - new version / revert: owner += newSize - oldSize (whoever performs it)
 *  - delete: owner -= current size
 */
function storageDelta(ownerId: string, delta: bigint) {
  return {
    where: { id: ownerId },
    data: {
      storageUsed:
        delta >= 0n ? { increment: delta } : { decrement: -delta },
    },
  }
}

/** Current state of a document row, read with a row lock (FOR UPDATE). */
type LockedDocument = {
  version: number
  storagePath: string
  size: bigint
  checksum: string
  uploadedById: string
  deletedAt: Date | null
}

async function lockDocument(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<LockedDocument> {
  const rows = await tx.$queryRaw<LockedDocument[]>`
    SELECT "version", "storagePath", "size", "checksum", "uploadedById", "deletedAt"
    FROM "Document"
    WHERE "id" = ${id}
    FOR UPDATE
  `

  const doc = rows[0]
  if (!doc || doc.deletedAt) throw ApiError.notFound("Document not found")
  return { ...doc, size: BigInt(doc.size) }
}

function shapeDoc(d: any) {
  return {
    ...d,
    size: Number(d.size),
    tags: d.tags?.map((t: any) => t.tag.name) ?? [],
    // DATE column → plain "YYYY-MM-DD" (no timezone shift in the UI).
    documentDate:
      d.documentDate instanceof Date
        ? d.documentDate.toISOString().slice(0, 10)
        : (d.documentDate ?? null),
  }
}

/**
 * Finds the most recent active document whose file name matches the
 * uploaded file (case-insensitive), limited to documents the uploader
 * can see. This is the identity used for automatic version replacement:
 * re-uploading a file with the same name updates the existing document
 * in place instead of creating a new one. Documents the uploader cannot
 * see are never overwritten.
 */
function findByFileName(fileName: string, allowed: string[] | null) {
  return prisma.document.findFirst({
    where: {
      deletedAt: null,
      fileName: { equals: fileName, mode: "insensitive" },
      ...visibleDocumentWhere(allowed),
    },
    orderBy: { createdAt: "desc" },
  })
}

/** Same bytes already stored? Returns the match and whether the uploader may see it. */
async function findDuplicateByChecksum(
  checksum: string,
  allowed: string[] | null,
) {
  const dup = await prisma.document.findFirst({
    where: { checksum, deletedAt: null },
    select: { id: true, title: true, categoryId: true },
  })

  if (!dup) return null

  return { ...dup, visible: canViewCategory(allowed, dup.categoryId) }
}

/**
 * Replace an existing document's file with a newer upload, preserving
 * the previous file as version history. The document keeps its id,
 * category and folder — only its stored file, checksum and version
 * number change. The old file is archived into DocumentVersion so it
 * stays downloadable, and the AI pipeline re-runs on the new content.
 */
async function createNewVersion(
  existing: {
    id: string
    title: string
  },
  file: Express.Multer.File,
  checksum: string,
  actor: { id: string; fullName: string },
  note?: string,
) {
  const fileType = resolveFileType(file.mimetype)
  const storagePath = buildStoragePath(actor.id, file.originalname)

  // Upload the new file first; if this fails nothing in the DB changes.
  await storage.upload(storagePath, file.buffer, file.mimetype)

  // Archive the current file and promote the new one atomically. The row
  // lock serialises concurrent versioning of the same document, so the
  // version number read here is the one being replaced.
  let updated
  try {
    updated = await prisma.$transaction(async (tx) => {
      const current = await lockDocument(tx, existing.id)

      await tx.documentVersion.create({
        data: {
          documentId: existing.id,
          version: current.version,
          storagePath: current.storagePath,
          size: current.size,
          checksum: current.checksum,
          uploadedById: current.uploadedById,
          note: note ?? null,
        },
      })

      const doc = await tx.document.update({
        where: { id: existing.id },
        data: {
          fileName: file.originalname,
          storagePath,
          mimeType: file.mimetype,
          fileType,
          size: BigInt(file.size),
          checksum,
          version: current.version + 1,
          status: "PROCESSING",
        },
        select: docCardSelect,
      })

      // The owner's counter now covers the new current file.
      await tx.user.update(
        storageDelta(current.uploadedById, BigInt(file.size) - current.size),
      )

      return doc
    })
  } catch (err) {
    await discardUploadedObject(storagePath)
    throw err
  }

  // Re-extract, re-chunk and re-embed the new content for AI search.
  enqueueDocumentProcessing(existing.id)

  await activityService.log({
    action: "UPLOAD",
    actorName: actor.fullName,
    userId: actor.id,
    targetType: "document",
    targetId: existing.id,
    targetTitle: updated.title,
    meta: { versioned: true, version: updated.version },
  })

  await prisma.notification
    .create({
      data: {
        userId: actor.id,
        title: "New version uploaded",
        body: `"${updated.title}" was updated to version ${updated.version}. The previous version was saved to history.`,
        type: "upload",
        link: "/documents",
      },
    })
    .catch(logSideEffectError("notification"))

  return shapeDoc(updated)
}

/**
 * Sort order for the documents list. Ties fall back to newest first,
 * then id, so pagination stays stable.
 */
function buildListOrderBy(
  sortBy: ListDocumentsInput["sortBy"],
  sortDir: ListDocumentsInput["sortDir"],
): Prisma.DocumentOrderByWithRelationInput[] {
  const dir: Prisma.SortOrder =
    sortDir ??
    (sortBy === "createdAt" ||
    sortBy === "size" ||
    sortBy === "documentDate" ||
    sortBy === "amount"
      ? "desc"
      : "asc")

  const tail: Prisma.DocumentOrderByWithRelationInput[] = [
    { createdAt: "desc" },
    { id: "asc" },
  ]

  switch (sortBy) {
    case "title":
      return [{ title: dir }, ...tail]
    case "size":
      return [{ size: dir }, ...tail]
    case "fileType":
      return [{ fileType: dir }, ...tail]
    case "status":
      return [{ status: dir }, ...tail]
    case "category":
      return [{ category: { name: dir } }, ...tail]
    case "folder":
      return [{ folder: { name: dir } }, ...tail]
    case "uploadedBy":
      return [{ uploadedBy: { fullName: dir } }, ...tail]
    case "documentDate":
      return [{ documentDate: { sort: dir, nulls: "last" } }, ...tail]
    case "amount":
      return [{ amount: { sort: dir, nulls: "last" } }, ...tail]
    case "partyName":
      return [{ partyName: { sort: dir, nulls: "last" } }, ...tail]
    case "createdAt":
      return [{ createdAt: dir }, { id: "asc" }]
    default:
      return tail
  }
}

/** Filters shared by the documents list and ZIP downloads. */
export type DocumentListFilters = Partial<
  Pick<
    ListDocumentsInput,
    | "q"
    | "categoryId"
    | "folderId"
    | "tagId"
    | "pinned"
    | "fileType"
    | "status"
    | "docKind"
    | "party"
    | "referenceNumber"
    | "dateFrom"
    | "dateTo"
    | "amountMin"
    | "amountMax"
  >
>

/**
 * Prisma `where` for active documents matching the list filters, limited
 * to what `allowed` (from visibleCategoryIds) lets the user see.
 */
export function buildDocumentWhere(
  allowed: string[] | null,
  filters: DocumentListFilters,
): Prisma.DocumentWhereInput {
  const {
    q,
    categoryId,
    folderId,
    tagId,
    pinned,
    fileType,
    status,
    docKind,
    party,
    referenceNumber,
    dateFrom,
    dateTo,
    amountMin,
    amountMax,
  } = filters

    const where: any = { deletedAt: null }

    // Restrict to visible categories. A requested categoryId narrows the
    // result further but can never widen it past what the user may see.
    if (categoryId) {
      where.categoryId = canViewCategory(allowed, categoryId)
        ? categoryId
        : { in: [] }
    } else if (allowed !== null) {
      where.categoryId = { in: allowed }
    }

    if (folderId) where.folderId = folderId

    if (pinned) where.isPinned = true

    if (fileType) where.fileType = fileType

    if (status) where.status = status

    // Structured key-field filters (permission filter above still applies).
    if (docKind) where.docKind = docKind

    if (party) {
      where.partyName = { contains: party, mode: "insensitive" }
    }

    if (referenceNumber) {
      where.referenceNumber = {
        contains: referenceNumber,
        mode: "insensitive",
      }
    }

    if (dateFrom || dateTo) {
      where.documentDate = {
        ...(dateFrom ? { gte: new Date(`${dateFrom}T00:00:00Z`) } : {}),
        ...(dateTo ? { lte: new Date(`${dateTo}T00:00:00Z`) } : {}),
      }
    }

    if (amountMin !== undefined || amountMax !== undefined) {
      where.amount = {
        ...(amountMin !== undefined ? { gte: amountMin } : {}),
        ...(amountMax !== undefined ? { lte: amountMax } : {}),
      }
    }

    if (tagId) {
      where.tags = {
        some: {
          tag: {
            id: tagId,
          },
        },
      }
    }

    
// Text search is pushed down to Postgres so only the current page
// is read, not the whole table. Each search term must appear in at
// least one of title / fileName / keyword / description (case
// insensitive); all terms must match (AND of per-term OR). Also
// matches the raw query as typed, so a multi-word phrase still works.
if (q?.trim()) {
  const raw = q.trim()

  const terms = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)

  const fieldsContain = (needle: string) => ({
    OR: [
      { title: { contains: needle, mode: "insensitive" as const } },
      { fileName: { contains: needle, mode: "insensitive" as const } },
      { keyword: { contains: needle, mode: "insensitive" as const } },
      { description: { contains: needle, mode: "insensitive" as const } },
      { partyName: { contains: needle, mode: "insensitive" as const } },
      { referenceNumber: { contains: needle, mode: "insensitive" as const } },
    ],
  })

  // Match when EITHER every term appears somewhere, OR the whole
  // query (as typed) appears in a single field.
  if (terms.length) {
    where.AND = [
      {
        OR: [
          { AND: terms.map(fieldsContain) },
          fieldsContain(raw),
        ],
      },
    ]
  } else {
    where.AND = [fieldsContain(raw)]
  }
}

  return where
}

/** Share links expire after 7 days unless another expiry is requested. */
export const DEFAULT_SHARE_EXPIRY_HOURS = 24 * 7

export const documentService = {
  async list(
    userId: string,
    role: Role,
    params: ListDocumentsInput,
  ) {
    const { page, pageSize, sortBy, sortDir } = params

    const allowed = await visibleCategoryIds(userId, role)

    const where = buildDocumentWhere(allowed, params)

    const [items, total] = await Promise.all([
      prisma.document.findMany({
        where,
        select: docCardSelect,
        orderBy: buildListOrderBy(sortBy, sortDir),
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),

      prisma.document.count({ where }),
    ])

    return {
      items: items.map(shapeDoc),
      total,
      page,
      pageSize,
    }
  },

  async upload(
    file: Express.Multer.File,
    input: UploadDocumentInput,
    actor: { id: string; fullName: string; role: Role },
  ) {
    if (!storage.enabled) {
      throw ApiError.internal(
        "Supabase Storage is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
      )
    }

    const allowed = await visibleCategoryIds(actor.id, actor.role)

    // Validate references and upload permission before anything is
    // written to storage.
    await assertTargetsExist(input, allowed)

    const checksum = crypto
      .createHash("sha256")
      .update(file.buffer)
      .digest("hex")

    // Automatic version replacement: if a document with the same file
    // name already exists, update it in place (keeping its folder and
    // category) and archive the old file as version history — unless the
    // bytes are identical, in which case there is nothing to update.
    const existingByName = await findByFileName(file.originalname, allowed)

    if (existingByName) {
      if (existingByName.checksum === checksum) {
        throw ApiError.conflict(
          `"${existingByName.title}" already contains this exact file — no changes detected.`,
          { documentId: existingByName.id, unchanged: true },
        )
      }

      // Only an admin or the original uploader may replace the file.
      if (!canUploadNewVersion(actor, existingByName)) {
        throw ApiError.conflict(versionConflictMessage(existingByName.title))
      }

      const updated = await createNewVersion(
        existingByName,
        file,
        checksum,
        actor,
      )

      return Object.assign(updated, { action: "versioned" as const })
    }

    // No name match — guard against the same bytes uploaded under a
    // different name (a true duplicate).
    const duplicate = await findDuplicateByChecksum(checksum, allowed)

    if (duplicate) {
      // Only reveal which document it is when the uploader may see it.
      throw duplicate.visible
        ? ApiError.conflict(
            `This file is already in the library as "${duplicate.title}"`,
            { documentId: duplicate.id },
          )
        : ApiError.conflict("This file has already been uploaded.")
    }

    const fileType = resolveFileType(file.mimetype)
    const storagePath = buildStoragePath(actor.id, file.originalname)

    await storage.upload(
      storagePath,
      file.buffer,
      file.mimetype,
    )

    let doc
    try {
      doc = await prisma.document.create({
        data: {
          title: input.title,
          description: input.description,
          keyword: input.keyword,
          fileName: file.originalname,
          storagePath,
          mimeType: file.mimetype,
          fileType,
          size: BigInt(file.size),
          checksum,
          status: "PROCESSING",
          categoryId: input.categoryId,
          folderId: input.folderId,
          uploadedById: actor.id,
        },
        select: docCardSelect,
      })
    } catch (err) {
      // Don't leave an object in storage that no document points to.
      await discardUploadedObject(storagePath)
      throw err
    }

    // Queue AI processing first, so a failing side effect below can never
    // leave the document stuck in PROCESSING.
    enqueueDocumentProcessing(doc.id)

    await prisma.user
      .update(storageDelta(actor.id, BigInt(file.size)))
      .catch(logSideEffectError("storageUsed update"))

    await activityService.log({
      action: "UPLOAD",
      actorName: actor.fullName,
      userId: actor.id,
      targetType: "document",
      targetId: doc.id,
      targetTitle: doc.title,
    })

    await prisma.notification
      .create({
        data: {
          userId: actor.id,
          title: "Document uploaded",
          body: `"${doc.title}" was uploaded and is being processed for AI search.`,
          type: "upload",
          link: "/documents",
        },
      })
      .catch(logSideEffectError("notification"))

    return shapeDoc(doc)
  },

  /** Upload many files at once. Each becomes its own document. */
  async bulkUpload(
    files: Express.Multer.File[],
    input: {
      categoryId?: string
      folderId?: string
    },
    actor: { id: string; fullName: string; role: Role },
  ) {
    if (!storage.enabled) {
      throw ApiError.internal("Supabase Storage is not configured.")
    }

    const categoryId = input.categoryId || undefined
    const folderId = input.folderId || undefined

    const allowed = await visibleCategoryIds(actor.id, actor.role)

    await assertTargetsExist({ categoryId, folderId }, allowed)

    const results: {
      fileName: string
      status: "uploaded" | "versioned" | "duplicate" | "failed"
      title?: string
      version?: number
      /** Why a file failed, when it is something the user can act on. */
      message?: string
    }[] = []

    for (const file of files) {
      try {
        const checksum = crypto
          .createHash("sha256")
          .update(file.buffer)
          .digest("hex")

        // Same file name → replace in place as a new version (unless the
        // bytes are unchanged). Keeps the document in its existing folder.
        const existingByName = await findByFileName(file.originalname, allowed)

        if (existingByName) {
          if (existingByName.checksum === checksum) {
            results.push({
              fileName: file.originalname,
              status: "duplicate",
            })
            continue
          }

          // Only an admin or the original uploader may replace the file.
          if (!canUploadNewVersion(actor, existingByName)) {
            results.push({
              fileName: file.originalname,
              status: "failed",
              message: versionConflictMessage(existingByName.title),
            })
            continue
          }

          const updated = await createNewVersion(
            existingByName,
            file,
            checksum,
            actor,
          )

          results.push({
            fileName: file.originalname,
            status: "versioned",
            title: updated.title,
            version: updated.version,
          })
          continue
        }

        const duplicate = await findDuplicateByChecksum(checksum, allowed)

        if (duplicate) {
          results.push({
            fileName: file.originalname,
            status: "duplicate",
          })
          continue
        }

        const fileType = resolveFileType(file.mimetype)
        const storagePath = buildStoragePath(actor.id, file.originalname)

        await storage.upload(
          storagePath,
          file.buffer,
          file.mimetype,
        )

        const title = file.originalname.replace(/\.[^.]+$/, "")

        let doc
        try {
          doc = await prisma.document.create({
            data: {
              title,
              fileName: file.originalname,
              storagePath,
              mimeType: file.mimetype,
              fileType,
              size: BigInt(file.size),
              checksum,
              status: "PROCESSING",
              categoryId,
              folderId,
              uploadedById: actor.id,
            },
            select: { id: true, title: true },
          })
        } catch (err) {
          await discardUploadedObject(storagePath)
          throw err
        }

        // Queue first: the side effects below must never leave the
        // document stuck in PROCESSING.
        enqueueDocumentProcessing(doc.id)

        await prisma.user
          .update(storageDelta(actor.id, BigInt(file.size)))
          .catch(logSideEffectError("storageUsed update"))

        await activityService.log({
          action: "UPLOAD",
          actorName: actor.fullName,
          userId: actor.id,
          targetType: "document",
          targetId: doc.id,
          targetTitle: doc.title,
        })

        results.push({
          fileName: file.originalname,
          status: "uploaded",
          title,
        })
      } catch (err) {
        console.error(
          `[bulkUpload] failed for ${file.originalname}:`,
          (err as Error).message,
        )

        results.push({
          fileName: file.originalname,
          status: "failed",
        })
      }
    }

    const uploaded = results.filter(
      (r) => r.status === "uploaded",
    ).length

    const versioned = results.filter(
      (r) => r.status === "versioned",
    ).length

    if (uploaded > 0 || versioned > 0) {
      const parts: string[] = []
      if (uploaded > 0) parts.push(`${uploaded} new`)
      if (versioned > 0) parts.push(`${versioned} updated to a new version`)

      await prisma.notification
        .create({
          data: {
            userId: actor.id,
            title: "Bulk upload complete",
            body: `${parts.join(" · ")} (of ${files.length} file(s)) — processing for AI search.`,
            type: "upload",
            link: "/documents",
          },
        })
        .catch(() => {})
    }

    return {
      total: files.length,
      results,
    }
  },

  async getDownloadUrl(
    id: string,
    userId: string,
    role: Role,
    actorName: string,
    forceDownload = false,
  ) {
    const doc = await prisma.document.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        fileName: true,
        storagePath: true,
        categoryId: true,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    const allowed = await visibleCategoryIds(userId, role)

    // 404 (not 403) so document ids can't be probed.
    if (!canViewCategory(allowed, doc.categoryId)) {
      throw ApiError.notFound("Document not found")
    }

    const url = await storage.signedUrl(
      doc.storagePath,
      60 * 60,
      forceDownload ? doc.fileName : undefined,
    )

    if (forceDownload) {
      await prisma.document.update({
        where: { id },
        data: {
          downloadCount: {
            increment: 1,
          },
        },
      })

      await activityService.log({
        action: "DOWNLOAD",
        actorName,
        userId,
        targetType: "document",
        targetId: doc.id,
        targetTitle: doc.title,
      })
    }

    return {
      url,
      fileName: doc.fileName,
    }
  },

  async remove(
    id: string,
    actor: { id: string; fullName: string },
  ) {
    const doc = await prisma.document.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    // Soft delete, and drop the document's AI chunks in the same
    // transaction: a deleted document is never searchable again (there is
    // no restore), and its embeddings would only bloat the HNSW index.
    // Stored files are kept; scripts/purge-deleted.ts removes them later.
    await prisma.$transaction([
      prisma.document.update({
        where: { id },
        data: {
          deletedAt: new Date(),
        },
      }),
      prisma.documentChunk.deleteMany({
        where: { documentId: id },
      }),
    ])

    // Owner's counter no longer covers this document's current file.
    await prisma.user
      .update(storageDelta(doc.uploadedById, -doc.size))
      .catch(logSideEffectError("storageUsed update"))

    await activityService.log({
      action: "DELETE",
      actorName: actor.fullName,
      userId: actor.id,
      targetType: "document",
      targetId: doc.id,
      targetTitle: doc.title,
    })

    return {
      success: true,
    }
  },

  async createShare(
    id: string,
    input: {
      password?: string
      expiresInHours?: number
      maxViews?: number
    },
    actor: { id: string; fullName: string; role: Role },
  ) {
    const doc = await prisma.document.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    // A user may only share a document they are allowed to view.
    const allowed = await visibleCategoryIds(actor.id, actor.role)

    // 404 (not 403) so document ids can't be probed.
    if (!canViewCategory(allowed, doc.categoryId)) {
      throw ApiError.notFound("Document not found")
    }

    const passwordHash = input.password
      ? await bcrypt.hash(input.password, 10)
      : undefined

    // Links always expire; 7 days unless the caller picks otherwise.
    const expiresInHours =
      input.expiresInHours ?? DEFAULT_SHARE_EXPIRY_HOURS

    const expiresAt = new Date(
      Date.now() + expiresInHours * 3600 * 1000,
    )

    const share = await prisma.share.create({
      data: {
        documentId: id,
        createdById: actor.id,
        // Unguessable 256-bit token (cuid is not cryptographically random).
        token: crypto.randomBytes(32).toString("base64url"),
        passwordHash,
        expiresAt,
        maxViews: input.maxViews,
      },
    })

    await activityService.log({
      action: "SHARE",
      actorName: actor.fullName,
      userId: actor.id,
      targetType: "document",
      targetId: doc.id,
      targetTitle: doc.title,
    })

    await prisma.notification
      .create({
        data: {
          userId: actor.id,
          title: "Share link created",
          body: `You created a share link for "${doc.title}".`,
          type: "share",
          link: "/documents",
        },
      })
      .catch(() => {})

    return {
      token: share.token,
      url: shareLinkFor(share.token),
      expiresAt: share.expiresAt,
      passwordProtected: Boolean(passwordHash),
    }
  },

  /** Toggle pin status for a document (admin only). */
  async togglePin(id: string) {
    const doc = await prisma.document.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    const updated = await prisma.document.update({
      where: { id },
      data: { isPinned: !doc.isPinned },
      select: { isPinned: true },
    })

    return {
      isPinned: updated.isPinned,
    }
  },

  /** Re-run the AI pipeline for a document. */
  async reprocess(
    id: string,
    actor: { id: string; fullName: string },
  ) {
    const doc = await prisma.document.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    await prisma.document.update({
      where: { id },
      data: {
        status: "PROCESSING",
      },
    })

    enqueueDocumentProcessing(id)

    await prisma.notification
      .create({
        data: {
          userId: actor.id,
          title: "Re-processing started",
          body: `"${doc.title}" is being re-processed for AI search.`,
          type: "info",
          link: "/documents",
        },
      })
      .catch(() => {})

    return {
      success: true,
    }
  },

  /**
   * List the version history of a document: the current (live) version
   * plus every archived previous version, newest first. Enforces the
   * same category-level view permission as download.
   */
  async listVersions(id: string, userId: string, role: Role) {
    const doc = await prisma.document.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        title: true,
        fileName: true,
        size: true,
        version: true,
        categoryId: true,
        updatedAt: true,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    const allowed = await visibleCategoryIds(userId, role)

    // 404 (not 403) so document ids can't be probed.
    if (!canViewCategory(allowed, doc.categoryId)) {
      throw ApiError.notFound("Document not found")
    }

    const history = await prisma.documentVersion.findMany({
      where: { documentId: id },
      orderBy: { version: "desc" },
      include: {
        uploadedBy: { select: { id: true, fullName: true } },
      },
    })

    return {
      documentId: doc.id,
      title: doc.title,
      current: {
        version: doc.version,
        fileName: doc.fileName,
        size: Number(doc.size),
        createdAt: doc.updatedAt,
        isCurrent: true,
      },
      history: history.map((v) => ({
        version: v.version,
        size: Number(v.size),
        note: v.note,
        uploadedBy: v.uploadedBy?.fullName ?? null,
        createdAt: v.createdAt,
        isCurrent: false,
      })),
    }
  },

  /**
   * Build a signed URL for a specific version of a document. The current
   * version resolves to the live file; older versions resolve to their
   * archived copy. Enforces the same category-level view permission.
   */
  async getVersionDownloadUrl(
    id: string,
    version: number,
    userId: string,
    role: Role,
    actorName: string,
  ) {
    const doc = await prisma.document.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        title: true,
        fileName: true,
        version: true,
        storagePath: true,
        categoryId: true,
      },
    })

    if (!doc) {
      throw ApiError.notFound("Document not found")
    }

    const allowed = await visibleCategoryIds(userId, role)

    // 404 (not 403) so document ids can't be probed.
    if (!canViewCategory(allowed, doc.categoryId)) {
      throw ApiError.notFound("Document not found")
    }

    let storagePath = doc.storagePath

    if (version !== doc.version) {
      const archived = await prisma.documentVersion.findFirst({
        where: { documentId: id, version },
        select: { storagePath: true },
      })

      if (!archived) {
        throw ApiError.notFound("That version was not found")
      }

      storagePath = archived.storagePath
    }

    const dotIndex = doc.fileName.lastIndexOf(".")
    const stem =
      dotIndex > 0 ? doc.fileName.slice(0, dotIndex) : doc.fileName
    const ext = dotIndex > 0 ? doc.fileName.slice(dotIndex) : ""
    const downloadName = `${stem} (v${version})${ext}`

    const url = await storage.signedUrl(storagePath, 60 * 60, downloadName)

    await activityService.log({
      action: "DOWNLOAD",
      actorName,
      userId,
      targetType: "document",
      targetId: doc.id,
      targetTitle: doc.title,
      meta: { version },
    })

    return { url, fileName: downloadName, version }
  },

  /**
   * Restore an older version as the current file. This is
   * non-destructive: the current file is first archived to history,
   * then a new version is created whose content equals the chosen old
   * version. The document keeps its id, folder and category. The AI
   * pipeline re-runs so search reflects the restored content.
   */
  async revertToVersion(
    id: string,
    version: number,
    actor: { id: string; fullName: string },
  ) {
    // Read the current version, archive it and promote the target under a
    // row lock, so concurrent reverts / uploads can't allocate the same
    // version number.
    const { doc, updated } = await prisma.$transaction(async (tx) => {
      const current = await lockDocument(tx, id)

      if (version === current.version) {
        throw ApiError.badRequest("That version is already the current one")
      }

      const target = await tx.documentVersion.findFirst({
        where: { documentId: id, version },
      })

      if (!target) {
        throw ApiError.notFound("That version was not found")
      }

      // Archive the current live file so nothing is lost.
      await tx.documentVersion.create({
        data: {
          documentId: id,
          version: current.version,
          storagePath: current.storagePath,
          size: current.size,
          checksum: current.checksum,
          uploadedById: current.uploadedById,
          note: `Replaced by revert to v${version}`,
        },
      })

      // Promote the chosen version's file to current.
      const promoted = await tx.document.update({
        where: { id },
        data: {
          storagePath: target.storagePath,
          size: target.size,
          checksum: target.checksum,
          version: current.version + 1,
          status: "PROCESSING",
        },
        select: docCardSelect,
      })

      // The owner's counter follows the current file's size.
      await tx.user.update(
        storageDelta(current.uploadedById, target.size - current.size),
      )

      return { doc: { id }, updated: promoted }
    })

    await activityService.log({
      action: "UPLOAD",
      actorName: actor.fullName,
      userId: actor.id,
      targetType: "document",
      targetId: doc.id,
      targetTitle: updated.title,
      meta: { reverted: true, from: version, to: updated.version },
    })

    await prisma.notification
      .create({
        data: {
          userId: actor.id,
          title: "Version restored",
          body: `"${updated.title}" was restored from version ${version} (now version ${updated.version}).`,
          type: "info",
          link: "/documents",
        },
      })
      .catch(logSideEffectError("notification"))

    enqueueDocumentProcessing(doc.id)

    return shapeDoc(updated)
  },
}
