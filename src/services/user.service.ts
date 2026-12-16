import { BCRYPT_ROUNDS } from "./auth.service.js"
import bcrypt from "bcryptjs"
import { prisma } from "../config/prisma.js"
import { ApiError } from "../utils/ApiError.js"
import type { CreateUserInput, UpdateUserInput } from "../validation/user.validation.js"

const userSelect = {
  id: true,
  fullName: true,
  username: true,
  email: true,
  role: true,
  department: true,
  departmentId: true,
  status: true,
  avatarUrl: true,
  storageUsed: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  dept: { select: { id: true, name: true, color: true } },
  permissions: {
    select: {
      categoryId: true,
      canView: true,
      canUpload: true,
      canDelete: true,
    },
  },
  _count: { select: { documents: true } },
} as const

/**
 * Guard against admins locking everyone (or themselves) out. Pure so it can
 * be unit-tested; returns the error message, or null when the change is OK.
 *
 *  - an admin may not remove their own ADMIN role, disable or delete themselves
 *  - the last active ADMIN may not be demoted, disabled or deleted
 */
export function adminLockoutError(args: {
  actorId: string
  target: { id: string; role: string; status: string }
  change: { role?: string; status?: string; delete?: boolean }
  /** Active, non-deleted ADMINs other than the target. */
  otherActiveAdmins: number
}): string | null {
  const { actorId, target, change, otherActiveAdmins } = args
  const isSelf = target.id === actorId

  const demotes = change.role !== undefined && change.role !== "ADMIN"
  const disables = change.status === "DISABLED"

  if (isSelf && change.delete) return "You cannot delete your own account"
  if (isSelf && demotes && target.role === "ADMIN") {
    return "You cannot remove your own admin role"
  }
  if (isSelf && disables) return "You cannot disable your own account"

  const removesActiveAdmin =
    target.role === "ADMIN" &&
    target.status === "ACTIVE" &&
    (demotes || disables || Boolean(change.delete))

  if (removesActiveAdmin && otherActiveAdmins === 0) {
    return "This is the last active admin. Make another user an active admin first."
  }

  return null
}

async function assertNoAdminLockout(
  actorId: string,
  target: { id: string; role: string; status: string },
  change: { role?: string; status?: string; delete?: boolean },
) {
  const otherActiveAdmins =
    target.role === "ADMIN"
      ? await prisma.user.count({
          where: {
            role: "ADMIN",
            status: "ACTIVE",
            deletedAt: null,
            id: { not: target.id },
          },
        })
      : 0

  const message = adminLockoutError({ actorId, target, change, otherActiveAdmins })
  if (message) throw ApiError.badRequest(message)
}

export const userService = {
  async list() {
    const users = await prisma.user.findMany({
      where: { deletedAt: null },
      select: userSelect,
      orderBy: { createdAt: "desc" },
    })

    return users
  },

  async create(input: CreateUserInput) {
    const exists = await prisma.user.findUnique({
      where: { username: input.username },
    })

    if (exists) {
      throw ApiError.conflict("Username is already taken")
    }

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS)

    return prisma.user.create({
      data: {
        fullName: input.fullName,
        username: input.username,
        email: input.email,
        passwordHash,
        role: input.role,
        department: input.department,
        departmentId: (input as any).departmentId || undefined,
        permissions: {
          create: input.categoryIds.map((categoryId) => ({
            categoryId,
            canView: true,
          })),
        },
      },
      select: userSelect,
    })
  },

  async update(id: string, input: UpdateUserInput, actorId: string) {
    const user = await prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!user) {
      throw ApiError.notFound("User not found")
    }

    await assertNoAdminLockout(actorId, user, {
      role: input.role,
      status: input.status,
    })

    return prisma.$transaction(async (tx) => {
      if (input.categoryIds) {
        await tx.permission.deleteMany({
          where: {
            userId: id,
          },
        })

        await tx.permission.createMany({
          data: input.categoryIds.map((categoryId) => ({
            userId: id,
            categoryId,
            canView: true,
          })),
          skipDuplicates: true,
        })
      }

      return tx.user.update({
        where: { id },
        data: {
          fullName: input.fullName,
          email: input.email,
          role: input.role,
          department: input.department,
          departmentId: (input as any).departmentId || undefined,
          status: input.status,
        },
        select: userSelect,
      })
    })
  },

  async setStatus(id: string, status: "ACTIVE" | "DISABLED", actorId: string) {
    const user = await prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!user) {
      throw ApiError.notFound("User not found")
    }

    await assertNoAdminLockout(actorId, user, { status })

    return prisma.user.update({
      where: { id },
      data: {
        status,
        // Disabling also kills any active sessions.
        ...(status === "DISABLED" ? { tokenVersion: { increment: 1 } } : {}),
      },
      select: userSelect,
    })
  },

  async resetPassword(id: string, password: string) {
    const user = await prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!user) {
      throw ApiError.notFound("User not found")
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS)

    await prisma.user.update({
      where: { id },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    })

    return { success: true }
  },

  async softDelete(id: string, requesterId: string) {
    if (id === requesterId) {
      throw ApiError.badRequest("You cannot delete your own account")
    }

    const user = await prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    })

    if (!user) {
      throw ApiError.notFound("User not found")
    }

    await assertNoAdminLockout(requesterId, user, { delete: true })

    await prisma.user.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        status: "DISABLED",
      },
    })

    return { success: true }
  },

  // ---------------------------------------------------------
  // CATEGORY ACCESS
  // ---------------------------------------------------------

  async getCategoryAccess() {
    const [users, categories] = await Promise.all([
      prisma.user.findMany({
        where: {
          deletedAt: null,
        },
        select: {
          id: true,
          fullName: true,
          username: true,
          email: true,
          role: true,
          status: true,
          permissions: {
            where: {
              canView: true,
            },
            select: {
              categoryId: true,
            },
          },
        },
        orderBy: {
          fullName: "asc",
        },
      }),

      prisma.category.findMany({
        where: {
          deletedAt: null,
          archived: false,
        },
        select: {
          id: true,
          name: true,
          slug: true,
          color: true,
          icon: true,
          description: true,
          sortOrder: true,
        },
        orderBy: [
          {
            sortOrder: "asc",
          },
          {
            name: "asc",
          },
        ],
      }),
    ])

    return {
      users: users.map((user) => ({
        id: user.id,
        fullName: user.fullName,
        username: user.username,
        email: user.email,
        role: user.role,
        status: user.status,
        categoryIds: user.permissions.map(
          (permission) => permission.categoryId,
        ),
      })),

      categories,
    }
  },

  async updateCategoryAccess(id: string, categoryIds: string[]) {
    const user = await prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      select: {
        id: true,
        fullName: true,
        username: true,
        role: true,
      },
    })

    if (!user) {
      throw ApiError.notFound("User not found")
    }

    // Remove duplicate category IDs.
    const uniqueCategoryIds = [...new Set(categoryIds)]

    // Verify that every selected category actually exists
    // and is currently active.
    const validCategories =
      uniqueCategoryIds.length > 0
        ? await prisma.category.findMany({
            where: {
              id: {
                in: uniqueCategoryIds,
              },
              deletedAt: null,
              archived: false,
            },
            select: {
              id: true,
            },
          })
        : []

    const validCategoryIds = validCategories.map(
      (category) => category.id,
    )

    if (validCategoryIds.length !== uniqueCategoryIds.length) {
      throw ApiError.badRequest(
        "One or more selected categories are invalid",
      )
    }

    await prisma.$transaction(async (tx) => {
      // Replace the user's current category access
      // with exactly what the admin selected.
      await tx.permission.deleteMany({
        where: {
          userId: id,
        },
      })

      if (validCategoryIds.length > 0) {
        await tx.permission.createMany({
          data: validCategoryIds.map((categoryId) => ({
            userId: id,
            categoryId,
            canView: true,
            canUpload: false,
            canDelete: false,
          })),
          skipDuplicates: true,
        })
      }
    })

    return {
      success: true,
      userId: user.id,
      fullName: user.fullName,
      username: user.username,
      role: user.role,
      categoryIds: validCategoryIds,
    }
  },
}