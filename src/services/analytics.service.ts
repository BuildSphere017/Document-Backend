import { prisma } from "../config/prisma.js"
import { dayLabel, istWindowStart, lastIstDayKeys } from "../utils/time.js"

/** Only what the analytics lists show — never extractedText / summary. */
const docRowSelect = {
  id: true,
  title: true,
  viewCount: true,
  downloadCount: true,
  createdAt: true,
  category: { select: { name: true } },
} as const

const TREND_DAYS = 14

const PALETTE = ["#2563EB", "#F97316", "#10B981", "#8B5CF6", "#0EA5E9", "#EF4444", "#EAB308", "#EC4899"]

export const analyticsService = {
  async overview() {
    const now = new Date()
    const since30 = new Date(now.getTime() - 30 * 24 * 3600 * 1000)

    const [
      totalDocuments, totalUsers, totalCategories, storageAgg,
      mostViewed, mostDownloaded, docsByCategory, categories,
      actionCounts, inactiveDocs, topUploaders,
    ] = await Promise.all([
      prisma.document.count({ where: { deletedAt: null } }),
      prisma.user.count({ where: { deletedAt: null } }),
      prisma.category.count({ where: { deletedAt: null, archived: false } }),
      prisma.document.aggregate({ where: { deletedAt: null }, _sum: { size: true } }),
      prisma.document.findMany({
        where: { deletedAt: null }, orderBy: { viewCount: "desc" }, take: 8,
        select: docRowSelect,
      }),
      prisma.document.findMany({
        where: { deletedAt: null }, orderBy: { downloadCount: "desc" }, take: 8,
        select: docRowSelect,
      }),
      prisma.document.groupBy({ by: ["categoryId"], where: { deletedAt: null }, _count: { _all: true } }),
      prisma.category.findMany({ where: { deletedAt: null } }),
      prisma.activityLog.groupBy({ by: ["action"], _count: { _all: true }, where: { createdAt: { gte: since30 } } }),
      prisma.document.findMany({
        where: { deletedAt: null, downloadCount: 0, viewCount: 0 },
        orderBy: { createdAt: "asc" }, take: 8, select: docRowSelect,
      }),
      prisma.document.groupBy({ by: ["uploadedById"], where: { deletedAt: null }, _count: { _all: true } }),
    ])

    const catMap = new Map<string, (typeof categories)[number]>(categories.map((c) => [c.id, c]))
    const categoryUsage = docsByCategory
      .filter((g) => g.categoryId)
      .map((g, i) => ({
        name: catMap.get(g.categoryId!)?.name ?? "Uncategorized",
        value: g._count._all,
        color: catMap.get(g.categoryId!)?.color ?? PALETTE[i % PALETTE.length],
      }))
      .sort((a, b) => b.value - a.value)

    // Activity over the last 14 days, bucketed by India-time calendar day
    // in the database (no need to load every log row). "createdAt" is a
    // UTC timestamp without zone, hence the UTC -> Asia/Kolkata conversion.
    const trendRows = await prisma.$queryRaw<
      { day: string; uploads: bigint; downloads: bigint; ai: bigint }[]
    >`
      SELECT
        to_char(date_trunc('day', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS day,
        COUNT(*) FILTER (WHERE action = 'UPLOAD')    AS uploads,
        COUNT(*) FILTER (WHERE action = 'DOWNLOAD')  AS downloads,
        COUNT(*) FILTER (WHERE action = 'AI_SEARCH') AS ai
      FROM "ActivityLog"
      WHERE "createdAt" >= ${istWindowStart(TREND_DAYS, now)}
        AND action IN ('UPLOAD', 'DOWNLOAD', 'AI_SEARCH')
      GROUP BY 1
    `
    const byDay = new Map(trendRows.map((r) => [r.day, r]))
    const activityTrend = lastIstDayKeys(TREND_DAYS, now).map((key) => {
      const r = byDay.get(key)
      return {
        date: dayLabel(key),
        uploads: Number(r?.uploads ?? 0),
        downloads: Number(r?.downloads ?? 0),
        ai: Number(r?.ai ?? 0),
      }
    })

    // resolve uploader names
    const uploaderIds = topUploaders.map((u) => u.uploadedById)
    const uploaders = await prisma.user.findMany({ where: { id: { in: uploaderIds } }, select: { id: true, fullName: true } })
    const uploaderMap = new Map(uploaders.map((u) => [u.id, u.fullName]))
    const topContributors = topUploaders
      .map((u) => ({ name: uploaderMap.get(u.uploadedById) ?? "Unknown", value: u._count._all }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 6)

    const actions = Object.fromEntries(actionCounts.map((a) => [a.action, a._count._all]))

    return {
      totals: {
        documents: totalDocuments,
        users: totalUsers,
        categories: totalCategories,
        storageUsed: Number(storageAgg._sum.size ?? 0),
        downloads30d: actions["DOWNLOAD"] ?? 0,
        aiSearches30d: actions["AI_SEARCH"] ?? 0,
        shares30d: actions["SHARE"] ?? 0,
      },
      mostViewed: mostViewed.map((d) => ({ id: d.id, title: d.title, count: d.viewCount, category: d.category?.name })),
      mostDownloaded: mostDownloaded.map((d) => ({ id: d.id, title: d.title, count: d.downloadCount, category: d.category?.name })),
      categoryUsage,
      activityTrend,
      inactive: inactiveDocs.map((d) => ({ id: d.id, title: d.title, category: d.category?.name, createdAt: d.createdAt })),
      topContributors,
    }
  },
}
