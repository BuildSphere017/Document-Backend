import type { Request, Response } from "express"

import { env } from "../config/env.js"
import {
  createZipTicket,
  redeemZipTicket,
  resolveZipSelection,
  streamZip,
  type ZipActor,
} from "../services/zip.service.js"
import type { DownloadZipInput } from "../validation/document.validation.js"

function actorOf(req: Request): ZipActor {
  return {
    id: req.user!.id,
    role: req.user!.role,
    fullName: req.user!.fullName,
  }
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Shown if someone opens an expired or already-used download link. */
function expiredPage(): string {
  const back = env.corsOrigin[0]
    ? `<p><a href="${escapeHtml(env.corsOrigin[0])}/documents">Back to Documents</a></p>`
    : ""

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Download link expired</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222">
<h1 style="font-size:1.25rem">This download link has expired</h1>
<p>ZIP download links work once, for 2 minutes. Go back to the documents page and download again.</p>
${back}
</body></html>`
}

export const zipController = {
  /** POST /documents/download-zip — resolve and stream in one request. */
  async download(req: Request, res: Response) {
    const actor = actorOf(req)
    const selection = await resolveZipSelection(
      actor,
      req.body as DownloadZipInput,
    )
    await streamZip(res, selection, actor, req.ip)
  },

  /**
   * POST /documents/download-zip/prepare — check the request and return a
   * single-use link the browser can download natively.
   */
  async prepare(req: Request, res: Response) {
    const actor = actorOf(req)
    const selection = await resolveZipSelection(
      actor,
      req.body as DownloadZipInput,
    )
    const ticket = createZipTicket(actor, selection)

    res.json({
      url: ticket.url,
      expiresAt: ticket.expiresAt,
      fileName: selection.archiveName,
      fileCount: selection.documents.length,
      unavailableCount: selection.skipped.length,
      totalBytes: selection.totalBytes,
    })
  },

  /**
   * GET /documents/download-zip/:token — no session needed: the random,
   * single-use, 2-minute token is the authorisation, and access was
   * checked when it was issued.
   */
  async downloadTicket(req: Request, res: Response) {
    const ticket = redeemZipTicket(String(req.params.token ?? ""))

    if (!ticket) {
      res
        .status(410)
        .setHeader("Cache-Control", "no-store")
        .type("html")
        .send(expiredPage())
      return
    }

    await streamZip(res, ticket.selection, ticket.actor, req.ip)
  },
}
