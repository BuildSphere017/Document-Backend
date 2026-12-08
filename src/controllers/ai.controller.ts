import type { Request, Response } from "express"
import { aiService } from "../services/ai.service.js"
import { encodeSseEvent } from "../services/ai/stream.js"
import { serialize } from "../utils/serialize.js"
import { ApiError } from "../utils/ApiError.js"

/** Keep-alive comment so proxies don't close an idle stream. */
const HEARTBEAT_MS = 15_000

export const aiController = {
  async search(req: Request, res: Response) {
    const data = await aiService.search(req.body.query, req.user!.id, req.user!.role, req.user!.fullName)
    res.json(serialize(data))
  },

  async chat(req: Request, res: Response) {
    const { question, documentId, history } = req.body
    const data = await aiService.chat(question, req.user!.id, req.user!.role, req.user!.fullName, documentId, history)
    res.json(serialize(data))
  },

  /**
   * POST /ai/chat/stream — Server-Sent Events:
   *   sources → delta… → followups → done   (or: error)
   */
  async chatStream(req: Request, res: Response) {
    const { question, documentId, history } = req.body

    res.status(200)
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    // no-transform stops the compression middleware from buffering the stream.
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("Connection", "keep-alive")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders()

    const controller = new AbortController()
    // "close" on the response fires when the client goes away before we finish.
    res.on("close", () => {
      if (!res.writableEnded) controller.abort()
    })

    const write = (event: string, data: unknown) => {
      if (res.writableEnded || controller.signal.aborted) return
      res.write(encodeSseEvent(event, serialize(data)))
    }

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n")
    }, HEARTBEAT_MS)

    try {
      await aiService.chatStream(
        question,
        req.user!.id,
        req.user!.role,
        req.user!.fullName,
        documentId,
        (event) => {
          switch (event.type) {
            case "sources":
              write("sources", { citations: event.citations, results: event.results })
              break
            case "delta":
              write("delta", { text: event.text })
              break
            case "followups":
              write("followups", { items: event.items })
              break
            case "done":
              write("done", { answer: event.answer })
              break
          }
        },
        controller.signal,
        history
      )
    } catch (error: any) {
      const status = error instanceof ApiError ? error.statusCode : 500
      const message =
        error instanceof ApiError && status < 500
          ? error.message
          : "The AI service is temporarily unavailable. Please try again."
      if (!(error instanceof ApiError)) {
        console.error("[ai:stream] failed:", error?.message ?? String(error))
      }
      write("error", { status, message })
    } finally {
      clearInterval(heartbeat)
      if (!res.writableEnded) res.end()
    }
  },

  async feedback(req: Request, res: Response) {
    await aiService.feedback(req.body, req.user!.id, req.user!.fullName)
    res.status(201).json({ ok: true })
  },
}
