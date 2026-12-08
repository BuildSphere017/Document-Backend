import type { Prisma, Role } from "@prisma/client"
import { prisma } from "../config/prisma.js"
import { ApiError } from "../utils/ApiError.js"

/**
 * Single source of truth for document visibility.
 *
 * Rule:
 *  - ADMIN and MANAGER can see every document.
 *  - Everyone else can only see documents whose category they have been
 *    granted `canView` on. Documents without a category are NOT visible
 *    to them (same rule for listing, AI search and direct access).
 */

/** Category IDs the user may view, or `null` meaning "everything". */
export async function visibleCategoryIds(
  userId: string,
  role: Role,
): Promise<string[] | null> {
  if (role === "ADMIN" || role === "MANAGER") return null

  const perms = await prisma.permission.findMany({
    where: { userId, canView: true },
    select: { categoryId: true },
  })

  return perms.map((p) => p.categoryId)
}

/** Prisma `where` fragment that restricts documents to visible categories. */
export function visibleDocumentWhere(
  allowed: string[] | null,
): Prisma.DocumentWhereInput {
  if (allowed === null) return {}

  // `in: []` matches nothing, which is what we want for no access.
  return { categoryId: { in: allowed } }
}

/** Can a user with this `allowed` list see a document in `categoryId`? */
export function canViewCategory(
  allowed: string[] | null,
  categoryId: string | null | undefined,
): boolean {
  if (allowed === null) return true
  return Boolean(categoryId && allowed.includes(categoryId))
}

/** Throw 403 unless the user can view a document in `categoryId`. */
export async function assertCanViewCategory(
  user: { id: string; role: Role },
  categoryId: string | null | undefined,
): Promise<void> {
  const allowed = await visibleCategoryIds(user.id, user.role)

  if (!canViewCategory(allowed, categoryId)) {
    throw ApiError.forbidden("You don't have access to this document")
  }
}

/**
 * Load an active document and verify the user may view it.
 * Returns 404 (not 403) when it is not visible so IDs can't be probed.
 */
export async function getViewableDocument(
  documentId: string,
  user: { id: string; role: Role },
) {
  const doc = await prisma.document.findFirst({
    where: { id: documentId, deletedAt: null },
    select: { id: true, title: true, categoryId: true },
  })

  if (!doc) throw ApiError.notFound("Document not found")

  const allowed = await visibleCategoryIds(user.id, user.role)

  if (!canViewCategory(allowed, doc.categoryId)) {
    throw ApiError.notFound("Document not found")
  }

  return doc
}
