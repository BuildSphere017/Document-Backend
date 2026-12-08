import type { Role } from "@prisma/client"
import { prisma } from "../config/prisma.js"
import {
  getViewableDocument,
  visibleCategoryIds,
  visibleDocumentWhere,
} from "./access.js"
import { docCardSelect } from "./document.service.js"

type Viewer = { id: string; role: Role }

export const favoriteService = {
  /** Toggle favorite — if already favorited, remove it; else add it. */
  async toggle(documentId: string, user: Viewer) {
    const existing = await prisma.favorite.findUnique({
      where: { userId_documentId: { userId: user.id, documentId } },
    })

    // Removing your own favourite is always allowed.
    if (existing) {
      await prisma.favorite.delete({
        where: { userId_documentId: { userId: user.id, documentId } },
      })
      return { favorited: false }
    }

    // Only documents the user may view can be favourited.
    await getViewableDocument(documentId, user)

    await prisma.favorite.create({ data: { userId: user.id, documentId } })
    return { favorited: true }
  },

  /** List favorited documents the user can still view. */
  async list(user: Viewer) {
    const allowed = await visibleCategoryIds(user.id, user.role)

    const favs = await prisma.favorite.findMany({
      where: {
        userId: user.id,
        document: { deletedAt: null, ...visibleDocumentWhere(allowed) },
      },
      select: {
        createdAt: true,
        document: { select: docCardSelect },
      },
      orderBy: { createdAt: "desc" },
    })

    return favs.map((f) => ({
      ...f.document,
      size: Number(f.document.size),
      tags: f.document.tags.map((t) => t.tag.name),
      favoritedAt: f.createdAt,
    }))
  },
}
