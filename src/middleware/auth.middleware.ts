import type { Request, Response, NextFunction } from "express"
import jwt from "jsonwebtoken"
import { env } from "../config/env.js"
import { prisma } from "../config/prisma.js"
import { ApiError } from "../utils/ApiError.js"
import type { Role } from "@prisma/client"
import {
  AUTH_COOKIE,
  CSRF_HEADER,
  CSRF_VALUE,
} from "../utils/authCookie.js"

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

export interface AuthUser {
  id: string
  role: Role
  fullName: string
  username: string
  department: string | null
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser
    }
  }
}

export interface JwtPayload {
  sub: string
  role: Role
  /** Token version; must match User.tokenVersion. */
  tv?: number
}

export async function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  try {
    /*
     * Browser sessions: httpOnly cookie.
     * Scripts / API clients: Authorization: Bearer <token>.
     */
    const cookieToken = req.cookies?.[AUTH_COOKIE] as string | undefined
    const header = req.headers.authorization
    const bearerToken = header?.startsWith("Bearer ")
      ? header.slice(7)
      : undefined

    const token = cookieToken || bearerToken

    if (!token) {
      throw ApiError.unauthorized("Missing access token")
    }

    /*
     * CSRF: cookies are sent automatically, so state-changing requests
     * authenticated by cookie must also carry our custom header, which a
     * cross-site page cannot add.
     */
    if (
      cookieToken &&
      !SAFE_METHODS.has(req.method) &&
      req.get(CSRF_HEADER) !== CSRF_VALUE
    ) {
      throw ApiError.forbidden("Missing request verification header")
    }

    const payload = jwt.verify(
      token,
      env.jwtSecret
    ) as JwtPayload

    const user = await prisma.user.findFirst({
      where: {
        id: payload.sub,
        deletedAt: null,
        status: "ACTIVE",
      },
      select: {
        id: true,
        role: true,
        fullName: true,
        username: true,
        department: true,
        tokenVersion: true,
        dept: { select: { name: true } },
      },
    })

    if (!user) {
      throw ApiError.unauthorized(
        "Account not found or disabled"
      )
    }

    /*
     * Tokens issued before logout / password change
     * carry an older version and are rejected.
     */
    if ((payload.tv ?? 0) !== user.tokenVersion) {
      throw ApiError.unauthorized(
        "Session expired. Please sign in again."
      )
    }

    req.user = {
      id: user.id,
      role: user.role,
      fullName: user.fullName,
      username: user.username,
      department: user.department ?? user.dept?.name ?? null,
    }

    next()
  } catch (err) {
    if (err instanceof ApiError) {
      return next(err)
    }

    next(
      ApiError.unauthorized(
        "Invalid or expired token"
      )
    )
  }
}

/**
 * Like `authenticate`, but never fails: sets req.user when the request
 * carries a valid session and continues anonymously otherwise.
 * Used by logout so an expired session can still clear its cookie.
 */
export function optionalAuthenticate(
  req: Request,
  res: Response,
  next: NextFunction
) {
  void authenticate(req, res, () => next())
}

/**
 * Role guard — use after `authenticate`.
 */
export function authorize(...roles: Role[]) {
  return (
    req: Request,
    _res: Response,
    next: NextFunction
  ) => {
    if (!req.user) {
      return next(ApiError.unauthorized())
    }

    if (
      roles.length &&
      !roles.includes(req.user.role)
    ) {
      return next(
        ApiError.forbidden(
          "You don't have permission to perform this action"
        )
      )
    }

    next()
  }
}

/**
 * Allows document upload for:
 *
 * ADMIN
 * OR
 * Users whose department is CRM
 *
 * This is intentionally separate from `authorize()`
 * because CRM is a department, not a role.
 *
 * Department is admin-managed only (users cannot
 * change it from their own profile).
 */
export function authorizeDocumentUpload(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  if (!req.user) {
    return next(ApiError.unauthorized())
  }

  const isAdmin = req.user.role === "ADMIN"

  const isCRM =
    req.user.department?.trim().toUpperCase() === "CRM"

  if (!isAdmin && !isCRM) {
    return next(
      ApiError.forbidden(
        "Only administrators and CRM users can upload documents"
      )
    )
  }

  next()
}