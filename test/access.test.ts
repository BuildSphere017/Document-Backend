import { test, describe, before, beforeEach } from "node:test"
import assert from "node:assert/strict"

/*
 * Hermetic setup: a strong test secret (so env.ts never throws) and a fake
 * Prisma client injected through the global singleton that
 * src/config/prisma.ts reuses. Modules are imported dynamically AFTER this.
 */
process.env.NODE_ENV = "test"
process.env.JWT_SECRET ??= "test-secret-0123456789abcdef0123456789abcdef"

type Perm = { userId: string; categoryId: string; canView: boolean }
type Doc = { id: string; title: string; categoryId: string | null; deletedAt: Date | null }

const db: { permissions: Perm[]; documents: Doc[] } = { permissions: [], documents: [] }

const fakePrisma = {
  permission: {
    async findMany({ where }: { where: { userId: string; canView: boolean } }) {
      return db.permissions
        .filter((p) => p.userId === where.userId && p.canView === where.canView)
        .map((p) => ({ categoryId: p.categoryId }))
    },
  },
  document: {
    async findFirst({ where }: { where: { id: string; deletedAt: null } }) {
      const d = db.documents.find((x) => x.id === where.id && x.deletedAt === null)
      return d ? { id: d.id, title: d.title, categoryId: d.categoryId } : null
    },
  },
}

;(globalThis as { prisma?: unknown }).prisma = fakePrisma

let access: typeof import("../src/services/access.js")

before(async () => {
  access = await import("../src/services/access.js")
})

beforeEach(() => {
  db.permissions = [
    { userId: "sales1", categoryId: "catA", canView: true },
    { userId: "sales1", categoryId: "catB", canView: false },
  ]
  db.documents = [
    { id: "docA", title: "A", categoryId: "catA", deletedAt: null },
    { id: "docB", title: "B", categoryId: "catB", deletedAt: null },
    { id: "docNull", title: "Uncategorised", categoryId: null, deletedAt: null },
    { id: "docGone", title: "Deleted", categoryId: "catA", deletedAt: new Date() },
  ]
})

describe("visibleCategoryIds", () => {
  test("ADMIN and MANAGER see everything (null)", async () => {
    assert.equal(await access.visibleCategoryIds("u", "ADMIN"), null)
    assert.equal(await access.visibleCategoryIds("u", "MANAGER"), null)
  })

  test("SALES only gets categories with canView", async () => {
    assert.deepEqual(await access.visibleCategoryIds("sales1", "SALES"), ["catA"])
  })

  test("SALES with no permissions gets an empty list", async () => {
    assert.deepEqual(await access.visibleCategoryIds("nobody", "SALES"), [])
  })
})

describe("visibleDocumentWhere", () => {
  test("no restriction for full access", () => {
    assert.deepEqual(access.visibleDocumentWhere(null), {})
  })

  test("restricts to allowed categories", () => {
    assert.deepEqual(access.visibleDocumentWhere(["catA"]), {
      categoryId: { in: ["catA"] },
    })
  })

  test("empty allow-list matches nothing (in: [])", () => {
    assert.deepEqual(access.visibleDocumentWhere([]), { categoryId: { in: [] } })
  })

  test("a requested categoryId can only narrow, never widen", () => {
    // Same composition document.service uses: AND the permission fragment
    // with the user's filter instead of overwriting categoryId.
    const where = {
      AND: [access.visibleDocumentWhere(["catA"]), { categoryId: "catB" }],
    }
    const matches = (doc: Doc) =>
      where.AND.every((clause) => {
        const c = (clause as { categoryId?: unknown }).categoryId
        if (c === undefined) return true
        if (typeof c === "string") return doc.categoryId === c
        return (c as { in: string[] }).in.includes(doc.categoryId ?? "")
      })
    assert.equal(db.documents.filter(matches).length, 0)
  })
})

describe("canViewCategory", () => {
  test("full access can view anything, including uncategorised", () => {
    assert.equal(access.canViewCategory(null, "catB"), true)
    assert.equal(access.canViewCategory(null, null), true)
  })

  test("restricted user: allowed yes, others no", () => {
    assert.equal(access.canViewCategory(["catA"], "catA"), true)
    assert.equal(access.canViewCategory(["catA"], "catB"), false)
  })

  test("restricted user cannot see uncategorised documents", () => {
    assert.equal(access.canViewCategory(["catA"], null), false)
    assert.equal(access.canViewCategory(["catA"], undefined), false)
  })
})

describe("assertCanViewCategory", () => {
  test("throws 403 for a forbidden category", async () => {
    await assert.rejects(
      access.assertCanViewCategory({ id: "sales1", role: "SALES" }, "catB"),
      (err: { statusCode?: number }) => err.statusCode === 403,
    )
  })

  test("passes for an allowed category", async () => {
    await access.assertCanViewCategory({ id: "sales1", role: "SALES" }, "catA")
  })
})

describe("getViewableDocument", () => {
  const sales = { id: "sales1", role: "SALES" as const }
  const admin = { id: "admin1", role: "ADMIN" as const }

  test("returns a visible document", async () => {
    const doc = await access.getViewableDocument("docA", sales)
    assert.equal(doc.id, "docA")
  })

  test("hidden category returns 404 (not 403) so IDs can't be probed", async () => {
    await assert.rejects(
      access.getViewableDocument("docB", sales),
      (err: { statusCode?: number }) => err.statusCode === 404,
    )
  })

  test("uncategorised is hidden from SALES but visible to ADMIN", async () => {
    await assert.rejects(
      access.getViewableDocument("docNull", sales),
      (err: { statusCode?: number }) => err.statusCode === 404,
    )
    const doc = await access.getViewableDocument("docNull", admin)
    assert.equal(doc.id, "docNull")
  })

  test("deleted documents are 404 even for ADMIN", async () => {
    await assert.rejects(
      access.getViewableDocument("docGone", admin),
      (err: { statusCode?: number }) => err.statusCode === 404,
    )
  })
})
