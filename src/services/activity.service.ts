import { prisma } from "../config/prisma.js"
import type { ActivityAction, Prisma } from "@prisma/client"

interface LogInput {
  action: ActivityAction
  actorName: string
  userId?: string | null
  targetType?: string
  targetId?: string
  targetTitle?: string
  meta?: Prisma.InputJsonValue
  ip?: string
}

export const activityService = {
  /** Fire-and-forget activity logging. Never throws into the request path. */
  async log(input: LogInput): Promise<void> {
    try {
      await prisma.activityLog.create({
        data: {
          action: input.action,
          actorName: input.actorName,
          userId: input.userId ?? undefined,
          targetType: input.targetType,
          targetId: input.targetId,
          targetTitle: input.targetTitle,
          meta: input.meta,
          ip: input.ip,
        },
      })
    } catch (err) {
      console.error("[activity] failed to log", err)
    }
  },

  async list(params: { action?: ActivityAction; limit?: number; cursor?: string }) {
    const { action, limit = 50, cursor } = params
    const items = await prisma.activityLog.findMany({
      where: action ? { action } : undefined,
      // id breaks ties between rows logged in the same millisecond, so the
      // order is total and the cursor (the last returned id) resumes exactly
      // after that row: Prisma compares (createdAt, id) against the cursor row.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    const hasMore = items.length > limit
    const page = items.slice(0, limit)
    return { items: page, nextCursor: hasMore ? page[page.length - 1].id : null }
  },
}
