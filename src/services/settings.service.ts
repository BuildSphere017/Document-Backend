import { BCRYPT_ROUNDS } from "./auth.service.js"
import bcrypt from "bcryptjs"
import { prisma } from "../config/prisma.js"
import { ApiError } from "../utils/ApiError.js"
import { env } from "../config/env.js"

export const settingsService = {
  async getProfile(userId: string) {
    const u = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, fullName: true, username: true, email: true, role: true, department: true, createdAt: true, lastLoginAt: true },
    })
    if (!u) throw ApiError.notFound("User not found")
    return u
  },
  // Department is NOT self-editable: it controls upload rights and is set by admins.
  async updateProfile(userId: string, data: { fullName?: string; email?: string }) {
    return prisma.user.update({
      where: { id: userId },
      data: { fullName: data.fullName, email: data.email || undefined },
      select: { id: true, fullName: true, username: true, email: true, role: true, department: true },
    })
  },
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const u = await prisma.user.findUnique({ where: { id: userId } })
    if (!u) throw ApiError.notFound("User not found")
    const ok = await bcrypt.compare(currentPassword, u.passwordHash)
    if (!ok) throw ApiError.badRequest("Current password is incorrect")
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS)
    // Revoke all existing sessions; the client must sign in again.
    await prisma.user.update({ where: { id: userId }, data: { passwordHash, tokenVersion: { increment: 1 } } })
    return { success: true }
  },
  async systemInfo() {
    return {
      aiProvider: env.ai.provider,
      storageBucket: env.supabase.bucket,
      storageConfigured: env.supabase.enabled,
      maxFileSizeMb: env.maxFileSizeMb,
    }
  },
}
