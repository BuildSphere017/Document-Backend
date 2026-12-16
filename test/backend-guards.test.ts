import { test, describe, before, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

/*
 * Upload / share / admin guards, against a fake Prisma client (injected
 * through the global singleton src/config/prisma.ts reuses) and a stubbed
 * storage layer. Modules are imported dynamically AFTER the fake is set.
 */
process.env.NODE_ENV = "test"
process.env.JWT_SECRET ??= "test-secret-0123456789abcdef0123456789abcdef"

type Doc = {
  id: string
  title: string
  fileName: string
  checksum: string
  categoryId: string | null
  uploadedById: string
  deletedAt: Date | null
}

const db: {
  permissions: { userId: string; categoryId: string; canView: boolean }[]
  documents: Doc[]
  share: any
  createFails: boolean
  txFails: boolean
} = { permissions: [], documents: [], share: null, createFails: false, txFails: false }

const fakePrisma = {
  permission: {
    async findMany({ where }: any) {
      return db.permissions
        .filter((p) => p.userId === where.userId && p.canView === where.canView)
        .map((p) => ({ categoryId: p.categoryId }))
    },
  },
  category: {
    async findFirst({ where }: any) {
      return ["catA", "catB"].includes(where.id) ? { id: where.id } : null
    },
  },
  folder: {
    async findFirst() {
      return { id: "f1" }
    },
  },
  document: {
    async findFirst({ where }: any) {
      const visible = (d: Doc) =>
        !where.categoryId || where.categoryId.in.includes(d.categoryId)
      if (where.fileName) {
        const name = where.fileName.equals.toLowerCase()
        return (
          db.documents.find(
            (d) => !d.deletedAt && d.fileName.toLowerCase() === name && visible(d),
          ) ?? null
        )
      }
      if (where.checksum) {
        return db.documents.find((d) => !d.deletedAt && d.checksum === where.checksum) ?? null
      }
      return null
    },
    async create() {
      if (db.createFails) throw new Error("db down")
      throw new Error("unexpected create")
    },
  },
  share: {
    async findUnique() {
      return db.share
    },
  },
  async $transaction() {
    if (db.txFails) throw new Error("tx failed")
    throw new Error("unexpected transaction")
  },
}

;(globalThis as { prisma?: unknown }).prisma = fakePrisma

let documentService: typeof import("../src/services/document.service.js")["documentService"]
let docModule: typeof import("../src/services/document.service.js")
let shareService: typeof import("../src/services/share.service.js")["shareService"]
let isShareActive: typeof import("../src/services/share.service.js")["isShareActive"]
let adminLockoutError: typeof import("../src/services/user.service.js")["adminLockoutError"]
let storage: any

const uploads: string[] = []
const removed: string[][] = []

before(async () => {
  docModule = await import("../src/services/document.service.js")
  documentService = docModule.documentService
  ;({ shareService, isShareActive } = await import("../src/services/share.service.js"))
  ;({ adminLockoutError } = await import("../src/services/user.service.js"))
  ;({ storage } = await import("../src/storage/supabase.storage.js"))

  storage.enabled = true
  storage.upload = async (path: string) => {
    uploads.push(path)
    return path
  }
  storage.remove = async (paths: string[]) => {
    removed.push(paths)
  }
})

const crm = { id: "crm1", fullName: "CRM User", role: "SALES" as const }
const admin = { id: "admin1", fullName: "Admin", role: "ADMIN" as const }

function file(name: string, content: string) {
  const buffer = Buffer.from(content)
  return {
    originalname: name,
    mimetype: "application/pdf",
    size: buffer.length,
    buffer,
  } as Express.Multer.File
}

function sha(content: string) {
  return createHash("sha256").update(content).digest("hex")
}

beforeEach(() => {
  uploads.length = 0
  removed.length = 0
  db.createFails = false
  db.txFails = false
  db.permissions = [{ userId: "crm1", categoryId: "catA", canView: true }]
  db.documents = [
    {
      id: "d1",
      title: "Price list",
      fileName: "price.pdf",
      checksum: "old",
      categoryId: "catA",
      uploadedById: "someoneElse",
      deletedAt: null,
    },
    {
      id: "d2",
      title: "Secret board minutes",
      fileName: "minutes.pdf",
      checksum: "",
      categoryId: "catB",
      uploadedById: "someoneElse",
      deletedAt: null,
    },
  ]
})

describe("upload guards", () => {
  test("non-admin cannot upload into a category they can't view (before storage)", async () => {
    await assert.rejects(
      documentService.upload(file("new.pdf", "x"), { title: "New", categoryId: "catB" }, crm),
      (err: any) => err.statusCode === 403,
    )
    assert.equal(uploads.length, 0)
  })

  test("same-name upload over someone else's document is a 409", async () => {
    await assert.rejects(
      documentService.upload(file("PRICE.pdf", "v2"), { title: "x", categoryId: "catA" }, crm),
      (err: any) =>
        err.statusCode === 409 &&
        err.message ===
          'A document named "Price list" already exists. Rename the file or ask an admin to upload a new version.',
    )
    assert.equal(uploads.length, 0)
  })

  test("duplicate bytes in a hidden category: generic message, no title", async () => {
    db.documents[1].checksum = sha("secret bytes")
    await assert.rejects(
      documentService.upload(file("other.pdf", "secret bytes"), { title: "x", categoryId: "catA" }, crm),
      (err: any) =>
        err.statusCode === 409 &&
        err.message === "This file has already been uploaded." &&
        !String(err.message).includes("Secret") &&
        err.details === undefined,
    )
  })

  test("failed document insert removes the uploaded object", async () => {
    db.createFails = true
    await assert.rejects(
      documentService.upload(file("brand-new.pdf", "fresh"), { title: "x", categoryId: "catA" }, crm),
      /db down/,
    )
    assert.equal(uploads.length, 1)
    assert.deepEqual(removed, [[uploads[0]]])
  })

  test("failed version transaction removes the new object (admin may version)", async () => {
    db.txFails = true
    await assert.rejects(
      documentService.upload(file("price.pdf", "v2"), { title: "x" }, admin),
      /tx failed/,
    )
    assert.equal(uploads.length, 1)
    assert.deepEqual(removed, [[uploads[0]]])
  })

  test("bulk: same-name conflict is reported per file", async () => {
    const res = await documentService.bulkUpload([file("price.pdf", "v2")], { categoryId: "catA" }, crm)
    assert.equal(res.results[0].status, "failed")
    assert.match(res.results[0].message ?? "", /already exists/)
    assert.equal(uploads.length, 0)
  })
})

describe("document helpers", () => {
  test("storage paths get a random suffix and a safe name", () => {
    const a = docModule.buildStoragePath("u1", "my file (1).pdf")
    const b = docModule.buildStoragePath("u1", "my file (1).pdf")
    assert.notEqual(a, b)
    assert.match(a, /^u1\/\d+-[0-9a-f]{8}-my_file__1_\.pdf$/)
  })

  test("only admins or the original uploader may version", () => {
    const doc = { uploadedById: "u1" }
    assert.equal(docModule.canUploadNewVersion({ id: "u1", role: "SALES" }, doc), true)
    assert.equal(docModule.canUploadNewVersion({ id: "u2", role: "MANAGER" }, doc), false)
    assert.equal(docModule.canUploadNewVersion({ id: "u2", role: "ADMIN" }, doc), true)
  })
})

describe("share links", () => {
  const baseShare = () => ({
    id: "s1",
    token: "t".repeat(43),
    revoked: false,
    expiresAt: new Date(Date.now() + 3_600_000),
    maxViews: null,
    viewCount: 0,
    passwordHash: null,
    document: {
      id: "d1",
      title: "Price list",
      fileName: "price.pdf",
      fileType: "PDF",
      mimeType: "application/pdf",
      size: 10n,
      storagePath: "p",
      categoryId: "catA",
      deletedAt: null,
    },
    createdBy: { id: "crm1", role: "SALES", status: "ACTIVE", deletedAt: null },
  })

  test("works while the creator can still view the document", async () => {
    db.share = baseShare()
    const info = await shareService.getInfo(db.share.token)
    assert.equal(info.title, "Price list")
  })

  for (const [label, mutate] of [
    ["creator disabled", (s: any) => (s.createdBy.status = "DISABLED")],
    ["creator deleted", (s: any) => (s.createdBy.deletedAt = new Date())],
    ["creator lost category access", (s: any) => (s.document.categoryId = "catB")],
    ["revoked", (s: any) => (s.revoked = true)],
  ] as const) {
    test(`uniform 404 when ${label}`, async () => {
      db.share = baseShare()
      mutate(db.share)
      await assert.rejects(
        shareService.getInfo(db.share.token),
        (err: any) =>
          err.statusCode === 404 &&
          err.message === "This share link is invalid or has expired.",
      )
    })
  }

  test("isShareActive", () => {
    const now = Date.now()
    const s = { revoked: false, expiresAt: null, maxViews: null, viewCount: 0 }
    assert.equal(isShareActive(s, now), true)
    assert.equal(isShareActive({ ...s, revoked: true }, now), false)
    assert.equal(isShareActive({ ...s, expiresAt: new Date(now - 1) }, now), false)
    assert.equal(isShareActive({ ...s, maxViews: 2, viewCount: 2 }, now), false)
    assert.equal(isShareActive({ ...s, maxViews: 2, viewCount: 1 }, now), true)
  })

  test("default share expiry is 7 days", () => {
    assert.equal(docModule.DEFAULT_SHARE_EXPIRY_HOURS, 168)
  })
})

describe("adminLockoutError", () => {
  const adminUser = { id: "a1", role: "ADMIN", status: "ACTIVE" }

  test("admin can't demote, disable or delete themselves", () => {
    assert.match(
      adminLockoutError({ actorId: "a1", target: adminUser, change: { role: "SALES" }, otherActiveAdmins: 3 }) ?? "",
      /own admin role/,
    )
    assert.match(
      adminLockoutError({ actorId: "a1", target: adminUser, change: { status: "DISABLED" }, otherActiveAdmins: 3 }) ?? "",
      /disable your own/,
    )
    assert.match(
      adminLockoutError({ actorId: "a1", target: adminUser, change: { delete: true }, otherActiveAdmins: 3 }) ?? "",
      /delete your own/,
    )
  })

  test("the last active admin can't be demoted, disabled or deleted", () => {
    for (const change of [{ role: "MANAGER" }, { status: "DISABLED" }, { delete: true }]) {
      assert.match(
        adminLockoutError({ actorId: "a2", target: adminUser, change, otherActiveAdmins: 0 }) ?? "",
        /last active admin/,
      )
    }
  })

  test("allowed changes", () => {
    // Another admin exists.
    assert.equal(
      adminLockoutError({ actorId: "a2", target: adminUser, change: { role: "SALES" }, otherActiveAdmins: 1 }),
      null,
    )
    // Keeping ADMIN / ACTIVE is a no-op change.
    assert.equal(
      adminLockoutError({ actorId: "a1", target: adminUser, change: { role: "ADMIN", status: "ACTIVE" }, otherActiveAdmins: 0 }),
      null,
    )
    // Non-admins are unaffected; a disabled admin can be deleted.
    assert.equal(
      adminLockoutError({ actorId: "a1", target: { id: "s1", role: "SALES", status: "ACTIVE" }, change: { delete: true }, otherActiveAdmins: 0 }),
      null,
    )
    assert.equal(
      adminLockoutError({ actorId: "a1", target: { id: "a3", role: "ADMIN", status: "DISABLED" }, change: { delete: true }, otherActiveAdmins: 0 }),
      null,
    )
  })
})
