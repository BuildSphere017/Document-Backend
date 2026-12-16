import { prisma } from "../config/prisma.js"
import { env } from "../config/env.js"
import type { Role } from "@prisma/client"
import { visibleCategoryIds, visibleDocumentWhere } from "./access.js"
import {
  dayLabel,
  istDateKey,
  istWindowStart,
  lastIstDayKeys,
  startOfIstDay,
} from "../utils/time.js"

const CATEGORY_PALETTE = ["#2563EB", "#F97316", "#10B981", "#8B5CF6", "#0EA5E9", "#EF4444", "#EAB308"]

/** Midnight of the current day in India time (independent of server TZ). */
const startOfToday = () => startOfIstDay()

const TREND_DAYS = 14

const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
  const start = Date.now()
  try {
    return await fn()
  } finally {
    console.log(`[Dashboard] ${name}: ${Date.now() - start}ms`)
  }
}

async function visibleCategoryFilter(userId: string, role: Role) {
  return visibleDocumentWhere(await visibleCategoryIds(userId, role))
}

export const dashboardService = {
  async overview(userId: string, role: Role) {
    const totalStart = Date.now()

    const today = startOfToday()
    const fourteenDaysAgo = istWindowStart(TREND_DAYS)

    const catFilter = await timed(
      "permissions",
      () => visibleCategoryFilter(userId, role),
    )

    const docWhere = { deletedAt: null, ...catFilter }

    const [
      totalDocuments,
      totalCategories,
      totalUsers,
      uploadsToday,
      downloadsToday,
      aiSearchesToday,
      storageAgg,
      docsByCategory,
      recentUploads,
      mostViewed,
      recentActivity,
      activeUsersToday,
      trendDocs,
      storageBeforeWindow,
      categories,
    ] = await Promise.all([
      timed("totalDocuments", () =>
        prisma.document.count({ where: docWhere }),
      ),

      timed("totalCategories", () =>
        prisma.category.count({
          where: { deletedAt: null, archived: false },
        }),
      ),

      timed("totalUsers", () =>
        prisma.user.count({
          where: { deletedAt: null },
        }),
      ),

      timed("uploadsToday", () =>
        prisma.document.count({
          where: { ...docWhere, createdAt: { gte: today } },
        }),
      ),

      timed("downloadsToday", () =>
        prisma.activityLog.count({
          where: {
            action: "DOWNLOAD",
            createdAt: { gte: today },
          },
        }),
      ),

      timed("aiSearchesToday", () =>
        prisma.activityLog.count({
          where: {
            action: "AI_SEARCH",
            createdAt: { gte: today },
          },
        }),
      ),

      timed("storageAgg", () =>
        prisma.document.aggregate({
          where: docWhere,
          _sum: { size: true },
        }),
      ),

      timed("docsByCategory", () =>
        prisma.document.groupBy({
          by: ["categoryId"],
          where: docWhere,
          _count: { _all: true },
        }),
      ),

      timed("recentUploads", () =>
        prisma.document.findMany({
          where: docWhere,
          orderBy: { createdAt: "desc" },
          take: 6,
          select: {
            id: true,
            title: true,
            fileName: true,
            fileType: true,
            size: true,
            createdAt: true,
            viewCount: true,
            category: {
              select: { id: true, name: true, color: true },
            },
            uploadedBy: {
              select: { id: true, fullName: true },
            },
          },
        }),
      ),

      timed("mostViewed", () =>
        prisma.document.findMany({
          where: docWhere,
          orderBy: { viewCount: "desc" },
          take: 6,
          select: {
            id: true,
            title: true,
            fileName: true,
            fileType: true,
            size: true,
            createdAt: true,
            viewCount: true,
            category: {
              select: { id: true, name: true, color: true },
            },
          },
        }),
      ),

      timed("recentActivity", () =>
        prisma.activityLog.findMany({
          where: role === "SALES" ? { userId } : undefined,
          orderBy: { createdAt: "desc" },
          take: 8,
        }),
      ),

      timed("activeUsersToday", () =>
        prisma.$queryRaw<[{ count: bigint }]>`
          SELECT COUNT(DISTINCT "userId") AS count
          FROM "ActivityLog"
          WHERE "createdAt" >= ${today}
          AND "userId" IS NOT NULL
        `.then((r) => Number(r[0]?.count ?? 0)),
      ),

      timed("storageTrend", () =>
        prisma.document.findMany({
          where: {
            ...docWhere,
            createdAt: { gte: fourteenDaysAgo },
          },
          select: { size: true, createdAt: true },
          orderBy: { createdAt: "asc" },
        }),
      ),

      // Storage of documents created before the window: the starting
      // point of the cumulative storage trend.
      timed("storageBeforeWindow", () =>
        prisma.document.aggregate({
          where: { ...docWhere, createdAt: { lt: fourteenDaysAgo } },
          _sum: { size: true },
        }),
      ),

      timed("categories", () =>
        prisma.category.findMany({
          where: { deletedAt: null },
          select: { id: true, name: true, color: true },
        }),
      ),
    ])

    const catMap = new Map(categories.map((c) => [c.id, c]))

    const categoryDistribution = docsByCategory
      .filter((g) => g.categoryId)
      .map((g, i) => {
        const cat = catMap.get(g.categoryId!)

        return {
          name: cat?.name ?? "Uncategorized",
          value: g._count._all,
          color: cat?.color ?? CATEGORY_PALETTE[i % CATEGORY_PALETTE.length],
        }
      })
      .sort((a, b) => b.value - a.value)

    // Bucket uploads by India-time calendar day.
    const byDay = new Map<string, number>()

    for (const d of trendDocs) {
      const key = istDateKey(d.createdAt)
      byDay.set(key, (byDay.get(key) ?? 0) + Number(d.size))
    }

    // Running total of storage (active documents the user can see) at the
    // end of each day: starts from everything created before the window,
    // then adds each day's uploads.
    const storageTrend: { date: string; bytes: number }[] = []
    let cumulative = Number(storageBeforeWindow._sum.size ?? 0)

    for (const key of lastIstDayKeys(TREND_DAYS)) {
      cumulative += byDay.get(key) ?? 0

      storageTrend.push({
        date: dayLabel(key),
        bytes: cumulative,
      })
    }

    console.log(`[Dashboard] TOTAL: ${Date.now() - totalStart}ms`)

    return {
      stats: {
        storageUsed: Number(storageAgg._sum.size ?? 0),
        storageLimit: env.storageLimitGb * 1024 * 1024 * 1024,
        totalDocuments,
        totalCategories,
        totalUsers,
        uploadsToday,
        downloadsToday,
        aiSearchesToday,
        activeUsersToday,
      },
      categoryDistribution,
      storageTrend,
      recentUploads,
      mostViewed,
      recentActivity,
      provider: env.ai.provider,
    }
  },
}