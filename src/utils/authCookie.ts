import type { CookieOptions, Response } from "express"
import jwt from "jsonwebtoken"
import { env } from "../config/env.js"

/** Name of the httpOnly cookie that carries the access token. */
export const AUTH_COOKIE = "access_token"

/**
 * Header the web app sends on every request. Required for state-changing
 * requests authenticated by cookie (CSRF defence on top of SameSite=Lax):
 * a cross-site form or image cannot set custom headers.
 */
export const CSRF_HEADER = "x-requested-with"
export const CSRF_VALUE = "makphalt"

function baseOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: env.isProd,
    sameSite: "lax",
    path: "/",
    ...(env.cookieDomain ? { domain: env.cookieDomain } : {}),
  }
}

/** Set the auth cookie; it expires together with the JWT. */
export function setAuthCookie(res: Response, token: string) {
  const decoded = jwt.decode(token) as { exp?: number } | null
  const maxAge = decoded?.exp
    ? Math.max(0, decoded.exp * 1000 - Date.now())
    : 24 * 60 * 60 * 1000

  res.cookie(AUTH_COOKIE, token, { ...baseOptions(), maxAge })
}

export function clearAuthCookie(res: Response) {
  res.clearCookie(AUTH_COOKIE, baseOptions())
}
