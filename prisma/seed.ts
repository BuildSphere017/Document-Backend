import { PrismaClient, Role } from "@prisma/client"
import bcrypt from "bcryptjs"
import "dotenv/config"

const prisma = new PrismaClient()

const slugify = (s: string) =>
  s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")

function requireStrongPassword(name: string): string {
  const value = process.env[name]
  if (!value || value.length < 10 || value === "choose-a-strong-password") {
    console.error(`✗ Set ${name} in .env to a strong password (10+ characters).`)
    process.exit(1)
  }
  return value
}

async function main() {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_PROD_SEED !== "true") {
    console.error("✗ Refusing to seed with NODE_ENV=production. Set ALLOW_PROD_SEED=true to override.")
    process.exit(1)
  }

  console.log("→ Seeding database…")

  // 1) Seed admin
  const {
    SEED_ADMIN_NAME = "Administrator",
    SEED_ADMIN_USERNAME = "admin",
    SEED_ADMIN_EMAIL = "admin@makphalt.com",
  } = process.env

  const SEED_ADMIN_PASSWORD = requireStrongPassword("SEED_ADMIN_PASSWORD")

  const passwordHash = await bcrypt.hash(SEED_ADMIN_PASSWORD, 12)

  const admin = await prisma.user.upsert({
    where: { username: SEED_ADMIN_USERNAME },
    update: {},
    create: {
      fullName: SEED_ADMIN_NAME,
      username: SEED_ADMIN_USERNAME,
      email: SEED_ADMIN_EMAIL,
      passwordHash,
      role: Role.ADMIN,
      department: "Management",
    },
  })
  console.log(`  ✓ Admin ready: ${admin.username}`)

  // 2) Default categories (from the original app)
  const categories = [
    { name: "Certifications", color: "#2563EB" },
    { name: "Marketing Material", color: "#F97316" },
    { name: "Price Lists", color: "#10B981" },
    { name: "Product Datasheets", color: "#8B5CF6" },
    { name: "Technical Specifications", color: "#0EA5E9" },
  ]

  for (const [i, c] of categories.entries()) {
    await prisma.category.upsert({
      where: { name: c.name },
      update: {},
      create: { name: c.name, slug: slugify(c.name), color: c.color, sortOrder: i },
    })
  }
  console.log(`  ✓ ${categories.length} categories ready`)

  // 3) Sample sales user (only when SEED_SALES_PASSWORD is provided)
  if (!process.env.SEED_SALES_PASSWORD) {
    console.log("  • Skipping sample sales user (SEED_SALES_PASSWORD not set)")
    console.log("✅ Seed complete.")
    return
  }

  const salesHash = await bcrypt.hash(requireStrongPassword("SEED_SALES_PASSWORD"), 12)
  const sales = await prisma.user.upsert({
    where: { username: "arunjoshi" },
    update: {},
    create: {
      fullName: "Arun Joshi",
      username: "arunjoshi",
      email: "arunjoshi@makphalt.com",
      passwordHash: salesHash,
      role: Role.SALES,
      department: "Sales",
    },
  })

  // Grant the sales user view access to all categories
  const allCats = await prisma.category.findMany()
  for (const cat of allCats) {
    await prisma.permission.upsert({
      where: { userId_categoryId: { userId: sales.id, categoryId: cat.id } },
      update: {},
      create: { userId: sales.id, categoryId: cat.id, canView: true },
    })
  }
  console.log(`  ✓ Sample sales user ready: ${sales.username}`)

  console.log("✅ Seed complete.")
  console.log(`\n   Login as admin → username: ${SEED_ADMIN_USERNAME} (password from SEED_ADMIN_PASSWORD)`)
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
