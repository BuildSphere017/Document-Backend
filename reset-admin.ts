/**
 * reset-admin.ts — force-reset the admin password.
 * Run with:  npx tsx reset-admin.ts
 * It sets the SEED_ADMIN_USERNAME account's password to SEED_ADMIN_PASSWORD (from .env),
 * re-enables it if disabled, and confirms the result.
 */
import "dotenv/config"
import bcrypt from "bcryptjs"
import { PrismaClient } from "@prisma/client"

const prisma = new PrismaClient()

async function main() {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_PROD_SEED !== "true") {
    console.error("❌ Refusing to run with NODE_ENV=production. Set ALLOW_PROD_SEED=true to override.")
    process.exit(1)
  }

  const username = process.env.SEED_ADMIN_USERNAME
  const password = process.env.SEED_ADMIN_PASSWORD

  if (!username || !password || password.length < 10 || password === "choose-a-strong-password") {
    console.error("❌ Set SEED_ADMIN_USERNAME and a strong SEED_ADMIN_PASSWORD (10+ chars) in .env.")
    process.exit(1)
  }

  const user = await prisma.user.findFirst({ where: { username } })
  if (!user) {
    console.error(`❌ No user found with username "${username}". Check SEED_ADMIN_USERNAME in .env.`)
    process.exit(1)
  }

  const passwordHash = await bcrypt.hash(password, 12)
  await prisma.user.update({
    where: { id: user.id },
    // Bump tokenVersion so any existing sessions for this account are revoked.
    data: { passwordHash, status: "ACTIVE", deletedAt: null, tokenVersion: { increment: 1 } },
  })

  // Verify it worked
  const updated = await prisma.user.findUnique({ where: { id: user.id } })
  const ok = await bcrypt.compare(password, updated!.passwordHash)

  console.log("────────────────────────────────────────")
  console.log(ok ? "✅ SUCCESS — admin password reset" : "❌ Something went wrong")
  console.log(`   Username: ${username}`)
  console.log(`   Status:   ${updated!.status}`)
  console.log("────────────────────────────────────────")
  await prisma.$disconnect()
  process.exit(0)
}

main().catch(async (e) => {
  console.error("❌ Error:", e.message)
  await prisma.$disconnect()
  process.exit(1)
})
