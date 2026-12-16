import { prisma } from "../config/prisma.js"
import { Prisma, type Role } from "@prisma/client"
import { ApiError } from "../utils/ApiError.js"
import { visibleCategoryIds, visibleDocumentWhere } from "./access.js"
import { docCardSelect } from "./document.service.js"

type Viewer = { id: string; role: Role }

/**
 * Sub-folder and document counts for a folder card. Documents are only
 * counted when the viewer may see them, so counts can't reveal documents
 * in categories the user has no access to.
 */
function folderCounts(allowed: string[] | null) {
  return {
    _count: {
      select: {
        children: {
          where: { deletedAt: null },
        },
        documents: {
          where: { deletedAt: null, ...visibleDocumentWhere(allowed) },
        },
      },
    },
  } satisfies Prisma.FolderInclude
}

function withCounts<
  T extends { _count: { children: number; documents: number } },
>(folder: T) {
  return {
    ...folder,
    childCount: folder._count.children,
    documentCount: folder._count.documents,
  }
}

/** Unique violation from the partial unique index on active folder names. */
function isUniqueViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === "P2002" || (err.meta as any)?.code === "23505"
  }
  return /\b23505\b|unique constraint/i.test((err as Error)?.message ?? "")
}

function nameConflict(message: string) {
  return (err: unknown): never => {
    if (isUniqueViolation(err)) throw ApiError.conflict(message)
    throw err
  }
}

export const folderService = {
  async list(parentId: string | null | undefined, user: Viewer) {
    const allowed = await visibleCategoryIds(user.id, user.role)

    const folders = await prisma.folder.findMany({
      where: {
        parentId: parentId ?? null,
        deletedAt: null,
      },
      orderBy: { name: "asc" },
      include: folderCounts(allowed),
    })

    return folders.map(withCounts)
  },

  async getById(id: string, user: Viewer) {
    const allowed = await visibleCategoryIds(user.id, user.role)

    const folder = await prisma.folder.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      include: {
        parent: true,
        children: {
          where: { deletedAt: null },
          orderBy: { name: "asc" },
          include: folderCounts(allowed),
        },
        // Only documents in categories the user may view, card fields only.
        documents: {
          where: { deletedAt: null, ...visibleDocumentWhere(allowed) },
          orderBy: { createdAt: "desc" },
          select: docCardSelect,
        },
      },
    })

    if (!folder) {
      throw ApiError.notFound("Folder not found")
    }

    return {
      ...folder,
      children: folder.children.map(withCounts),
      documents: folder.documents.map((d) => ({
        ...d,
        size: Number(d.size),
        tags: d.tags.map((t) => t.tag.name),
      })),
    }
  },

  async create(
    name: string,
    parentId: string | null,
    createdById: string
  ) {
    const trimmedName = name.trim()

    if (!trimmedName) {
      throw ApiError.badRequest("Folder name is required")
    }

    if (parentId) {
      const parent = await prisma.folder.findFirst({
        where: {
          id: parentId,
          deletedAt: null,
        },
      })

      if (!parent) {
        throw ApiError.notFound("Parent folder not found")
      }
    }

    const exists = await prisma.folder.findFirst({
      where: {
        parentId,
        name: {
          equals: trimmedName,
          mode: "insensitive",
        },
        deletedAt: null,
      },
    })

    if (exists) {
      throw ApiError.conflict(
        parentId
          ? "A folder with this name already exists inside this folder"
          : "A root folder with this name already exists"
      )
    }

    // The check above is a fast path; the case-insensitive partial unique
    // index (prisma/sql/05_folder_name_ci.sql) is the real guard against
    // concurrent creates.
    return prisma.folder
      .create({
        data: {
          name: trimmedName,
          parentId,
          createdById,
        },
        include: {
          createdBy: {
            select: {
              id: true,
              fullName: true,
              username: true,
            },
          },
        },
      })
      .catch(
        nameConflict(
          parentId
            ? "A folder with this name already exists inside this folder"
            : "A root folder with this name already exists",
        ),
      )
  },

  async rename(id: string, name: string) {
    const trimmedName = name.trim()

    if (!trimmedName) {
      throw ApiError.badRequest("Folder name is required")
    }

    const folder = await prisma.folder.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!folder) {
      throw ApiError.notFound("Folder not found")
    }

    const exists = await prisma.folder.findFirst({
      where: {
        id: { not: id },
        parentId: folder.parentId,
        name: {
          equals: trimmedName,
          mode: "insensitive",
        },
        deletedAt: null,
      },
    })

    if (exists) {
      throw ApiError.conflict(
        "A folder with this name already exists here"
      )
    }

    return prisma.folder
      .update({
        where: { id },
        data: {
          name: trimmedName,
        },
      })
      .catch(nameConflict("A folder with this name already exists here"))
  },

  async remove(id: string) {
    // Check-then-delete in one transaction so the emptiness check and the
    // soft delete see the same state.
    await prisma.$transaction(async (tx) => {
      const folder = await tx.folder.findFirst({
        where: {
          id,
          deletedAt: null,
        },
        include: {
          _count: {
            select: {
              children: {
                where: { deletedAt: null },
              },
              documents: {
                where: { deletedAt: null },
              },
            },
          },
        },
      })

      if (!folder) {
        throw ApiError.notFound("Folder not found")
      }

      if (folder._count.children > 0) {
        throw ApiError.conflict(
          "Cannot delete a folder that still contains subfolders"
        )
      }

      if (folder._count.documents > 0) {
        throw ApiError.conflict(
          "Cannot delete a folder that still contains documents"
        )
      }

      await tx.folder.update({
        where: { id },
        data: {
          deletedAt: new Date(),
        },
      })
    })

    return { success: true }
  },

  async move(id: string, newParentId: string | null) {
    const folder = await prisma.folder.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!folder) {
      throw ApiError.notFound("Folder not found")
    }

    if (id === newParentId) {
      throw ApiError.badRequest(
        "A folder cannot be moved inside itself"
      )
    }

    if (newParentId) {
      const destination = await prisma.folder.findFirst({
        where: {
          id: newParentId,
          deletedAt: null,
        },
      })

      if (!destination) {
        throw ApiError.notFound("Destination folder not found")
      }

      // Prevent moving a folder into one of its own descendants.
      let currentParentId: string | null = destination.parentId

      while (currentParentId) {
        if (currentParentId === id) {
          throw ApiError.badRequest(
            "A folder cannot be moved inside one of its own subfolders"
          )
        }

        const parent = await prisma.folder.findFirst({
          where: {
            id: currentParentId,
            deletedAt: null,
          },
          select: {
            parentId: true,
          },
        })

        currentParentId = parent?.parentId ?? null
      }
    }

    const exists = await prisma.folder.findFirst({
      where: {
        id: { not: id },
        parentId: newParentId,
        name: {
          equals: folder.name,
          mode: "insensitive",
        },
        deletedAt: null,
      },
    })

    if (exists) {
      throw ApiError.conflict(
        "A folder with the same name already exists in the destination"
      )
    }

    return prisma.folder
      .update({
        where: { id },
        data: {
          parentId: newParentId,
        },
      })
      .catch(
        nameConflict(
          "A folder with the same name already exists in the destination",
        ),
      )
  },

  async moveDocument(documentId: string, folderId: string | null) {
    const document = await prisma.document.findFirst({
      where: {
        id: documentId,
        deletedAt: null,
      },
    })

    if (!document) {
      throw ApiError.notFound("Document not found")
    }

    if (folderId) {
      const folder = await prisma.folder.findFirst({
        where: {
          id: folderId,
          deletedAt: null,
        },
      })

      if (!folder) {
        throw ApiError.notFound("Destination folder not found")
      }
    }

    const updated = await prisma.document.update({
      where: { id: documentId },
      data: {
        folderId,
      },
      // Card fields only (no extractedText / storagePath / checksum).
      select: { ...docCardSelect, folder: true },
    })

    return {
      ...updated,
      size: Number(updated.size),
      tags: updated.tags.map((t) => t.tag.name),
    }
  },
}