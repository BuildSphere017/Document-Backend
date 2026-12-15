import rateLimit from "express-rate-limit"

/** Global limiter — generous, protects against abuse. */
export const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests, please try again later." },
})

/**
 * Per-user limiter for AI endpoints (each call costs money).
 * Must run after `authenticate` so req.user is set.
 */
export const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `user:${req.user?.id ?? req.ip}`,
  message: { message: "Too many AI requests. Please wait a minute and try again." },
})

/**
 * Per-user limiter for ZIP downloads (each one can stream hundreds of MB
 * from storage). Must run after `authenticate`.
 */
export const zipLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `user:${req.user?.id ?? req.ip}`,
  message: { message: "Too many ZIP downloads. Please wait a few minutes and try again." },
})

/** Strict limiter for auth endpoints — mitigates brute-force. */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many login attempts, please try again later." },
})
