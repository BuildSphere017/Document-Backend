import type { Role } from "@prisma/client"
import { prisma } from "../config/prisma.js"
import {
  getViewableDocument,
  visibleCategoryIds,
  visibleDocumentWhere,
} from "./access.js"

export const tagService = {
  /**
   * List tags with the number of documents the caller can see.
   * Restricted users only get tags used on documents they can view,
   * so tag names/counts from hidden categories don't leak.
   */
  async listAll(user: { id: string; role: Role }) {
    const allowed = await visibleCategoryIds(user.id, user.role)

    const visibleDocTag = {
      document: { deletedAt: null, ...visibleDocumentWhere(allowed) },
    }

    const tags = await prisma.tag.findMany({
      where:
        allowed === null ? undefined : { documents: { some: visibleDocTag } },
      include: {
        _count: { select: { documents: { where: visibleDocTag } } },
      },
      orderBy: { name: "asc" },
    })

    return tags.map((t) => ({ id: t.id, name: t.name, count: t._count.documents }))
  },

  /** Set tags for a document — replaces existing tags. */
  async setForDocument(
    documentId: string,
    tagNames: string[],
    user: { id: string; role: Role },
  ) {
    // Document must exist and be visible to the caller.
    await getViewableDocument(documentId, user)

    const names = [
      ...new Set(
        tagNames.map((name) => name.trim().toLowerCase()).filter(Boolean),
      ),
    ]

    return prisma.$transaction(async (tx) => {
      const tags = await Promise.all(
        names.map((name) =>
          tx.tag.upsert({
            where: { name },
            create: { name },
            update: {},
          }),
        ),
      )

      await tx.documentTag.deleteMany({ where: { documentId } })

      if (tags.length) {
        await tx.documentTag.createMany({
          data: tags.map((t) => ({ documentId, tagId: t.id })),
          skipDuplicates: true,
        })
      }

      return tags.map((t) => t.name)
    })
  },
}
