import bcrypt from "bcryptjs"
import { prisma } from "../config/prisma.js"
import { env } from "../config/env.js"
import { storage } from "../storage/supabase.storage.js"
import { ApiError } from "../utils/ApiError.js"
import { activityService } from "./activity.service.js"

/** Signed file URLs handed out through a share link expire quickly. */
const SHARE_URL_TTL_SECONDS = 5 * 60

/**
 * Base URL of the web app, used to build public share links.
 * FRONTEND_URL wins; otherwise the first CORS origin is used.
 */
export function frontendBaseUrl(): string {
  const base = process.env.FRONTEND_URL?.trim() || env.corsOrigin[0] || ""
  return base.replace(/\/+$/, "")
}

export function shareLinkFor(token: string): string {
  return `${frontendBaseUrl()}/share/${token}`
}

/**
 * Loads a share by token and checks that it is still usable.
 * Every failure returns the same 404 so tokens can't be probed.
 */
async function loadActiveShare(token: string) {
  const share = await prisma.share.findUnique({
    where: { token },
    include: {
      document: {
        select: {
          id: true,
          title: true,
          fileName: true,
          fileType: true,
          mimeType: true,
          size: true,
          storagePath: true,
          deletedAt: true,
        },
      },
    },
  })

  const unavailable = () =>
    new ApiError(404, "This share link is invalid or has expired.")

  if (!share || share.revoked || share.document.deletedAt) {
    throw unavailable()
  }

  if (share.expiresAt && share.expiresAt.getTime() <= Date.now()) {
    throw unavailable()
  }

  if (share.maxViews != null && share.viewCount >= share.maxViews) {
    throw unavailable()
  }

  return share
}

export const shareService = {
  /** Public metadata for the share page (no file URL). */
  async getInfo(token: string) {
    const share = await loadActiveShare(token)

    return {
      title: share.document.title,
      fileName: share.document.fileName,
      fileType: share.document.fileType,
      mimeType: share.document.mimeType,
      size: share.document.size,
      expiresAt: share.expiresAt,
      passwordProtected: Boolean(share.passwordHash),
    }
  },

  /**
   * Redeem a share: checks the password (if any), counts the view and
   * returns a short-lived signed URL for preview or download.
   */
  async access(
    token: string,
    input: { password?: string; download?: boolean },
    ip?: string,
  ) {
    const share = await loadActiveShare(token)

    if (share.passwordHash) {
      const ok = input.password
        ? await bcrypt.compare(input.password, share.passwordHash)
        : false

      // 403 (not 401): the web client treats 401 as "session expired"
      // and would send a public visitor to the login page.
      if (!ok) {
        throw ApiError.forbidden(
          input.password ? "Incorrect password." : "This link needs a password.",
        )
      }
    }

    // Count the view atomically, respecting maxViews under concurrency.
    const counted = await prisma.share.updateMany({
      where: {
        id: share.id,
        ...(share.maxViews != null
          ? { viewCount: { lt: share.maxViews } }
          : {}),
      },
      data: { viewCount: { increment: 1 } },
    })

    if (counted.count === 0) {
      throw new ApiError(404, "This share link is invalid or has expired.")
    }

    const url = await storage.signedUrl(
      share.document.storagePath,
      SHARE_URL_TTL_SECONDS,
      input.download ? share.document.fileName : undefined,
    )

    await activityService.log({
      action: "LINK_VIEW",
      actorName: "Shared link",
      targetType: "document",
      targetId: share.document.id,
      targetTitle: share.document.title,
      meta: { shareId: share.id, download: Boolean(input.download) },
      ip,
    })

    return {
      url,
      fileName: share.document.fileName,
      expiresInSeconds: SHARE_URL_TTL_SECONDS,
    }
  },
}
