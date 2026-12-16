import type { Request, Response, NextFunction } from "express"
import { Prisma } from "@prisma/client"
import multer from "multer"
import { ApiError } from "../utils/ApiError.js"
import { env } from "../config/env.js"

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction) {
  next(ApiError.notFound("Route not found"))
}

/**
 * Log only safe fields. Never log raw error objects: axios errors carry
 * request config/headers, which include provider API keys.
 */
function logError(req: Request, err: unknown) {
  const e = err as any
  console.error("[error]", {
    method: req.method,
    path: req.originalUrl?.split("?")[0],
    name: e?.name,
    message: e?.message ?? String(err),
    code: e?.code,
    status: e?.response?.status ?? e?.statusCode,
    stack: env.isProd ? undefined : e?.stack,
  })
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  // Known application error
  if (err instanceof ApiError) {
    if (err.statusCode >= 500) {
      logError(req, err)
      // 5xx messages can carry internal detail (storage / provider errors);
      // the real message is logged above, clients get a generic one.
      // 502/503 are only thrown with deliberately user-facing text
      // ("AI service temporarily unavailable", "server is busy …").
      const userFacing = err.statusCode === 502 || err.statusCode === 503
      if (env.isProd && !userFacing) {
        return res.status(err.statusCode).json({ message: "Internal server error" })
      }
    }
    return res.status(err.statusCode).json({
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    })
  }

  // Upload errors (too large, too many files, …)
  if (err instanceof multer.MulterError) {
    const mb = env.maxFileSizeMb
    const messages: Partial<Record<multer.ErrorCode, [number, string]>> = {
      LIMIT_FILE_SIZE: [413, `File is too large. Maximum size is ${mb} MB per file.`],
      LIMIT_FILE_COUNT: [413, `Too many files. Upload at most ${env.bulkUploadMaxFiles} files at once.`],
      LIMIT_UNEXPECTED_FILE: [400, "Unexpected file field in upload."],
    }
    const [status, message] = messages[err.code] ?? [400, `Upload error: ${err.message}`]
    return res.status(status).json({ message })
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // Unique-constraint violation → 409
    if (err.code === "P2002") {
      const field = (err.meta?.target as string[])?.join(", ") ?? "field"
      return res.status(409).json({ message: `A record with this ${field} already exists` })
    }
    if (err.code === "P2025") {
      return res.status(404).json({ message: "Record not found" })
    }
    // Foreign-key violation (e.g. unknown categoryId) → 400
    if (err.code === "P2003") {
      return res.status(400).json({ message: "A referenced record does not exist" })
    }
  }

  // Malformed JSON body
  if ((err as any)?.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON body" })
  }

  logError(req, err)
  return res.status(500).json({
    message: "Internal server error",
    ...(env.isProd ? {} : { error: err instanceof Error ? err.message : String(err) }),
  })
}
