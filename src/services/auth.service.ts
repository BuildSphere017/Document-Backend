import bcrypt from "bcryptjs"
import jwt from "jsonwebtoken"
import { prisma } from "../config/prisma.js"
import { env } from "../config/env.js"
import { ApiError } from "../utils/ApiError.js"
import { activityService } from "./activity.service.js"
import type { LoginInput } from "../validation/auth.validation.js"

const publicUser = (u: {
  id: string
  fullName: string
  username: string
  email: string | null
  role: string
  department: string | null
  status: string
  avatarUrl: string | null
  storageUsed: bigint
  lastLoginAt: Date | null
  createdAt: Date
  updatedAt: Date
}) => ({
  id: u.id,
  fullName: u.fullName,
  username: u.username,
  email: u.email,
  role: u.role,
  department: u.department,
  status: u.status,
  avatarUrl: u.avatarUrl,
  storageUsed: Number(u.storageUsed),
  lastLoginAt: u.lastLoginAt,
  createdAt: u.createdAt,
  updatedAt: u.updatedAt,
})

const sign = (userId: string, role: string, tokenVersion: number) =>
  jwt.sign(
    { sub: userId, role, tv: tokenVersion },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn } as jwt.SignOptions,
  )

const timed = async <T>(
  name: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const start = Date.now()

  try {
    return await fn()
  } finally {
    console.log(`[Auth] ${name}: ${Date.now() - start}ms`)
  }
}

/**
 * bcrypt cost for password hashes. 10 is the widely recommended minimum and
 * ~4x faster than 12 — important on a small (shared-CPU) server.
 */
export const BCRYPT_ROUNDS = 10

/** bcrypt hash of a random string, used to equalise timing for unknown usernames. */
const DUMMY_HASH = bcrypt.hashSync("dummy-password-for-timing", BCRYPT_ROUNDS)

export const authService = {
  /** Revoke every token issued to this user so far. */
  async revokeTokens(userId: string) {
    await prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    })
  },

  async login(input: LoginInput, ip?: string) {
    const totalStart = Date.now()

    const user = await timed("user lookup", () =>
      prisma.user.findFirst({
        where: {
          username: input.username,
          deletedAt: null,
        },
        select: {
          id: true,
          fullName: true,
          username: true,
          email: true,
          passwordHash: true,
          role: true,
          department: true,
          status: true,
          avatarUrl: true,
          storageUsed: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
          tokenVersion: true,
        },
      }),
    )

    if (!user) {
      // Spend similar time as a real check so usernames can't be probed by timing.
      await bcrypt.compare(input.password, DUMMY_HASH)
      throw ApiError.unauthorized("Invalid username or password")
    }

    const valid = await timed(
      "bcrypt",
      () => bcrypt.compare(input.password, user.passwordHash),
    )

    if (!valid) {
      throw ApiError.unauthorized("Invalid username or password")
    }

    // Only reveal "disabled" to someone who knows the password.
    if (user.status === "DISABLED") {
      throw ApiError.forbidden("This account has been disabled")
    }

    // Older hashes used cost 12, which takes ~1.5 s per login on the free
    // server. Re-hash once at the current cost (10) — transparent to the user.
    if (bcrypt.getRounds(user.passwordHash) > BCRYPT_ROUNDS) {
      void bcrypt
        .hash(input.password, BCRYPT_ROUNDS)
        .then((passwordHash) =>
          prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
        )
        .catch((err) => console.error("[auth] password rehash failed", err?.message ?? err))
    }

    void prisma.user
      .update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      })
      .catch((err) => {
        console.error("[auth] lastLoginAt update failed", err)
      })

    void activityService.log({
      action: "LOGIN",
      actorName: user.fullName,
      userId: user.id,
      ip,
    })

    const accessToken = sign(user.id, user.role, user.tokenVersion)

    console.log(`[Auth] login total: ${Date.now() - totalStart}ms`)

    return {
      accessToken,
      user: publicUser(user),
    }
  },

  async me(userId: string) {
    const user = await prisma.user.findFirst({
      where: {
        id: userId,
        deletedAt: null,
      },
    })

    if (!user) {
      throw ApiError.notFound("User not found")
    }

    return publicUser(user)
  },
}