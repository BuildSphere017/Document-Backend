import type { Request, Response } from "express"
import { env } from "../config/env.js"
import { authService } from "../services/auth.service.js"
import { serialize } from "../utils/serialize.js"
import { clearAuthCookie, setAuthCookie } from "../utils/authCookie.js"

export const authController = {
  async login(req: Request, res: Response) {
    const ip = req.ip
    const { accessToken, user } = await authService.login(req.body, ip)

    // Browser sessions use an httpOnly cookie; JS never sees the token.
    setAuthCookie(res, accessToken)

    res.json(
      serialize(
        env.authReturnToken ? { user, accessToken } : { user }
      )
    )
  },

  async me(req: Request, res: Response) {
    const user = await authService.me(req.user!.id)
    res.json(serialize(user))
  },

  async logout(req: Request, res: Response) {
    // Invalidate every token issued to this user, then drop the cookie.
    if (req.user) await authService.revokeTokens(req.user.id)
    clearAuthCookie(res)
    res.json({ success: true })
  },
}
