import { Router } from "express"
import rateLimit from "express-rate-limit"
import { z } from "zod"

import { shareService } from "../services/share.service.js"
import { validate } from "../middleware/validate.middleware.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { serialize } from "../utils/serialize.js"

/**
 * Public share-link routes (no login). Tightly rate limited per IP
 * because they are unauthenticated and accept passwords.
 */
const shareLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests, please try again later." },
})

const tokenParams = z.object({
  token: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
})

const accessSchema = z.object({
  password: z.string().max(200).optional(),
  download: z.boolean().optional(),
})

const router = Router()

router.use(shareLimiter)

router.get(
  "/:token",
  validate(tokenParams, "params"),
  asyncHandler(async (req, res) => {
    const data = await shareService.getInfo(req.params.token)
    res.set("Cache-Control", "no-store")
    res.json(serialize(data))
  }),
)

router.post(
  "/:token/access",
  validate(tokenParams, "params"),
  validate(accessSchema),
  asyncHandler(async (req, res) => {
    const data = await shareService.access(req.params.token, req.body, req.ip)
    res.set("Cache-Control", "no-store")
    res.json(serialize(data))
  }),
)

export default router
