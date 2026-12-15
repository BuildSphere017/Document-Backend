import { test, describe, before, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { Readable } from "node:stream"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

/*
 * End-to-end tests of the ZIP download routes against a fake Prisma client
 * and a fake storage layer: builds real ZIPs and reads them back.
 */
process.env.NODE_ENV = "test"
process.env.JWT_SECRET ??= "test-secret-0123456789abcdef0123456789abcdef"
process.env.ZIP_MAX_FILES = "30"
process.env.ZIP_MAX_TOTAL_MB = "5"
process.env.ZIP_BUFFER_MAX_MB = "1"
delete process.env.PUBLIC_API_URL
delete process.env.RENDER_EXTERNAL_URL

type Doc = {
  id: string
  title: string
  fileName: string
  storagePath: string
  size: bigint
  categoryId: string | null
  folderId: string | null
  deletedAt: Date | null
  createdAt: Date
  downloadCount: number
}

type Folder = { id: string; name: string; parentId: string | null; deletedAt: Date | null }

const db: {
  permissions: { userId: string; categoryId: string; canView: boolean }[]
  categories: { id: string; name: string }[]
  folders: Folder[]
  documents: Doc[]
  activity: unknown[]
} = { permissions: [], categories: [], folders: [], documents: [], activity: [] }

/** Just enough of Prisma's `where` semantics for these queries. */
function matches(row: any, where: any): boolean {
  if (!where) return true
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue
    if (key === "AND") {
      if (!(cond as any[]).every((w) => matches(row, w))) return false
    } else if (key === "OR") {
      if (!(cond as any[]).some((w) => matches(row, w))) return false
    } else {
      const value = row[key]
      if (cond && typeof cond === "object" && !(cond instanceof Date)) {
        if ("in" in (cond as any) && !(cond as any).in.includes(value)) return false
        if ("contains" in (cond as any)) {
          const needle = String((cond as any).contains).toLowerCase()
          if (!String(value ?? "").toLowerCase().includes(needle)) return false
        }
      } else if (value !== cond) {
        return false
      }
    }
  }
  return true
}

const fakePrisma = {
  permission: {
    async findMany({ where }: any) {
      return db.permissions
        .filter((p) => p.userId === where.userId && p.canView === where.canView)
        .map((p) => ({ categoryId: p.categoryId }))
    },
  },
  category: {
    async findUnique({ where }: any) {
      return db.categories.find((c) => c.id === where.id) ?? null
    },
  },
  folder: {
    async findMany({ where }: any) {
      return db.folders.filter((f) => matches(f, where))
    },
    async findFirst({ where }: any) {
      return db.folders.find((f) => matches(f, where)) ?? null
    },
  },
  document: {
    async findMany({ where, take }: any) {
      const rows = db.documents
        .filter((d) => matches(d, where))
        .sort((a, b) => a.title.localeCompare(b.title))
      return take ? rows.slice(0, take) : rows
    },
    async count({ where }: any) {
      return db.documents.filter((d) => matches(d, where)).length
    },
    async updateMany({ where }: any) {
      const hit = db.documents.filter((d) => matches(d, where))
      hit.forEach((d) => (d.downloadCount += 1))
      return { count: hit.length }
    },
  },
  activityLog: {
    async create({ data }: any) {
      db.activity.push(data)
      return data
    },
  },
}

;(globalThis as { prisma?: unknown }).prisma = fakePrisma

let server: Server
let baseUrl: string
let currentUser = { id: "admin1", role: "ADMIN", fullName: "Admin" }

/** Storage behaviour per path. */
const missingPaths = new Set<string>()
const flakyPaths = new Map<string, number>() // path → failures left
const brokenMidStream = new Set<string>()
const reads: string[] = []

before(async () => {
  const express = (await import("express")).default
  const { storage } = await import("../src/storage/supabase.storage.js")
  const { zipController } = await import("../src/controllers/zip.controller.js")
  const { validate } = await import("../src/middleware/validate.middleware.js")
  const { downloadZipSchema } = await import("../src/validation/document.validation.js")
  const { asyncHandler } = await import("../src/utils/asyncHandler.js")
  const { errorHandler } = await import("../src/middleware/error.middleware.js")

  const content = (path: string) => Buffer.from(`content of ${path}`)

  ;(storage as any).downloadBuffer = async (path: string) => {
    reads.push(`buffer:${path}`)
    if (missingPaths.has(path)) throw new Error("Object not found")
    const left = flakyPaths.get(path) ?? 0
    if (left > 0) {
      flakyPaths.set(path, left - 1)
      throw new Error("Temporary storage error")
    }
    return content(path)
  }

  ;(storage as any).downloadStream = async (path: string) => {
    reads.push(`stream:${path}`)
    if (missingPaths.has(path)) throw new Error("Object not found")
    if (brokenMidStream.has(path)) {
      return new Readable({
        read() {
          this.push(Buffer.alloc(64 * 1024, 1))
          setImmediate(() => this.destroy(new Error("connection reset")))
        },
      })
    }
    return Readable.from([content(path)])
  }

  const app = express()
  app.use(express.json())

  // Mirrors document.routes.ts: the token link needs no session.
  app.get("/zip/:token", asyncHandler(zipController.downloadTicket))

  const withUser = (req: any, _res: any, next: any) => {
    req.user = currentUser
    next()
  }
  app.post("/zip/prepare", withUser, validate(downloadZipSchema), asyncHandler(zipController.prepare))
  app.post("/zip", withUser, validate(downloadZipSchema), asyncHandler(zipController.download))
  app.use(errorHandler)

  server = app.listen(0)
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => server?.close())

beforeEach(async () => {
  const { _clearZipTickets } = await import("../src/services/zip.service.js")
  _clearZipTickets()
  currentUser = { id: "admin1", role: "ADMIN", fullName: "Admin" }
  missingPaths.clear()
  flakyPaths.clear()
  brokenMidStream.clear()
  reads.length = 0
  db.activity = []
  db.permissions = [{ userId: "sales1", categoryId: "catA", canView: true }]
  db.categories = [
    { id: "catA", name: "Bitumen" },
    { id: "catB", name: "Emulsions / Primers" },
    { id: "catC", name: "बिटुमेन" },
  ]
  db.folders = [
    { id: "f1", name: "Clients", parentId: null, deletedAt: null },
    { id: "f2", name: "Acme", parentId: "f1", deletedAt: null },
    { id: "f3", name: "2026", parentId: "f2", deletedAt: null },
    { id: "f4", name: "Old", parentId: "f1", deletedAt: new Date() },
  ]
  db.documents = Array.from({ length: 25 }, (_, i) => ({
    id: `doc${i}`,
    title: i < 2 ? "Bitumen 60/70 TDS" : `TDS ${String(i).padStart(2, "0")}`,
    fileName: `upload_${i}.pdf`,
    storagePath: `docs/${i}.pdf`,
    size: 1000n,
    categoryId: i < 20 ? "catA" : "catB",
    folderId: null,
    deletedAt: null,
    createdAt: new Date(2026, 0, i + 1),
    downloadCount: 0,
  }))
})

function post(path: string, body: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

const postZip = (body: unknown) => post("/zip", body)

async function readZip(res: Response) {
  const JSZip = (await import("jszip")).default
  return JSZip.loadAsync(Buffer.from(await res.arrayBuffer()))
}

const DATE = /\d{4}-\d{2}-\d{2}/.source

describe("POST /documents/download-zip (direct stream)", () => {
  test("25 selected documents → one valid ZIP with de-duplicated names", async () => {
    const res = await postZip({ documentIds: db.documents.map((d) => d.id) })

    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "application/zip")
    assert.match(
      res.headers.get("content-disposition") ?? "",
      new RegExp(`^attachment; filename="Makphalt-Documents-${DATE}\\.zip"`),
    )

    const zip = await readZip(res)
    const names = Object.keys(zip.files).sort()

    assert.equal(names.length, 25)
    assert.ok(names.includes("Bitumen 60-70 TDS.pdf"))
    assert.ok(names.includes("Bitumen 60-70 TDS (2).pdf"))
    assert.ok(!names.includes("_manifest.txt"), "no manifest when nothing skipped")
    assert.equal(await zip.file("TDS 05.pdf")!.async("string"), "content of docs/5.pdf")

    // Logged once, and each included document counted as downloaded.
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(db.activity.length, 1)
    assert.ok(db.documents.every((d) => d.downloadCount === 1))
  })

  test("unreadable files are skipped and listed in _manifest.txt", async () => {
    missingPaths.add("docs/3.pdf")

    const res = await postZip({ documentIds: ["doc3", "doc4", "nope"] })
    assert.equal(res.status, 200)

    const zip = await readZip(res)
    assert.deepEqual(Object.keys(zip.files).sort(), ["TDS 04.pdf", "_manifest.txt"])

    const manifest = await zip.file("_manifest.txt")!.async("string")
    assert.match(manifest, /Files included: 1 of 3/)
    assert.match(manifest, /TDS 03\.pdf: file is missing/)
    assert.match(manifest, /Document nope: not found/)
  })

  test("a storage error on a small file is retried once", async () => {
    flakyPaths.set("docs/3.pdf", 1)

    const zip = await readZip(await postZip({ documentIds: ["doc3"] }))
    assert.deepEqual(Object.keys(zip.files), ["TDS 03.pdf"])
    assert.deepEqual(reads, ["buffer:docs/3.pdf", "buffer:docs/3.pdf"])
  })

  test("files over ZIP_BUFFER_MAX_MB are streamed, not buffered", async () => {
    db.documents[5].size = 2n * 1024n * 1024n

    const zip = await readZip(await postZip({ documentIds: ["doc5", "doc6"] }))
    assert.equal(Object.keys(zip.files).length, 2)
    assert.deepEqual(reads.sort(), ["buffer:docs/6.pdf", "stream:docs/5.pdf"])
  })

  test("a streamed file failing mid-transfer aborts instead of saving a corrupt ZIP", async () => {
    db.documents[5].size = 2n * 1024n * 1024n
    brokenMidStream.add("docs/5.pdf")

    const res = await postZip({ documentIds: ["doc5"] })
    await assert.rejects(res.arrayBuffer())
  })

  test("SALES users only get documents in categories they can view", async () => {
    currentUser = { id: "sales1", role: "SALES", fullName: "Sales" }

    const zip = await readZip(await postZip({ documentIds: ["doc1", "doc21"] }))
    assert.deepEqual(Object.keys(zip.files).sort(), [
      "Bitumen 60-70 TDS.pdf",
      "_manifest.txt",
    ])
  })

  test("nothing visible → 404 JSON, not an empty ZIP", async () => {
    currentUser = { id: "sales1", role: "SALES", fullName: "Sales" }

    const res = await postZip({ documentIds: ["doc21", "doc22"] })
    assert.equal(res.status, 404)
    assert.equal((await res.json()).message, "No documents available to download")
  })

  test("category filter zips the whole category and is named after it", async () => {
    const res = await postZip({ filter: { categoryId: "catB" } })
    assert.match(
      res.headers.get("content-disposition") ?? "",
      new RegExp(`filename="Makphalt-Emulsions - Primers-${DATE}\\.zip"`),
    )
    const zip = await readZip(res)
    assert.equal(Object.keys(zip.files).length, 5)
  })

  test("non-English names survive via filename*", async () => {
    db.documents[0].categoryId = "catC"
    const res = await postZip({ filter: { categoryId: "catC" } })
    const header = res.headers.get("content-disposition") ?? ""
    assert.match(header, /filename\*=UTF-8''Makphalt-%E0%A4/)
    await res.arrayBuffer()
  })

  test("folder + includeSubfolders keeps the folder structure", async () => {
    db.documents[0].folderId = "f1"
    db.documents[1].folderId = "f2"
    db.documents[2].folderId = "f3"
    db.documents[3].folderId = "f4" // deleted folder: excluded

    const res = await postZip({ filter: { folderId: "f1", includeSubfolders: true } })
    assert.match(
      res.headers.get("content-disposition") ?? "",
      new RegExp(`filename="Makphalt-Clients-${DATE}\\.zip"`),
    )
    const zip = await readZip(res)
    assert.deepEqual(
      Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort(),
      [
        "Acme/2026/TDS 02.pdf",
        "Acme/Bitumen 60-70 TDS.pdf",
        "Bitumen 60-70 TDS.pdf",
      ],
    )
  })

  test("folder without includeSubfolders matches the folder view only", async () => {
    db.documents[0].folderId = "f1"
    db.documents[1].folderId = "f2"

    const zip = await readZip(await postZip({ filter: { folderId: "f1" } }))
    assert.deepEqual(Object.keys(zip.files), ["Bitumen 60-70 TDS.pdf"])
  })

  test("over the file-count limit → 413 with a clear message", async () => {
    db.documents.push(
      ...Array.from({ length: 10 }, (_, i) => ({
        ...db.documents[0],
        id: `extra${i}`,
        title: `Extra ${i}`,
      })),
    )

    const res = await postZip({ filter: {} })
    assert.equal(res.status, 413)
    assert.match((await res.json()).message, /35 documents .* at most 30/)
  })

  test("over the total-size limit → 413", async () => {
    db.documents[0].size = 6n * 1024n * 1024n

    const res = await postZip({ documentIds: ["doc0"] })
    assert.equal(res.status, 413)
    assert.match((await res.json()).message, /6\.0 MB .* at most 5\.0 MB/)
  })

  test("rejects a body with both or neither of documentIds / filter", async () => {
    assert.equal((await postZip({})).status, 400)
    assert.equal((await postZip({ documentIds: ["doc1"], filter: {} })).status, 400)
  })
})

describe("prepare + single-use link", () => {
  test("prepare checks the request, and the link downloads once without a session", async () => {
    const prep = await post("/zip/prepare", { documentIds: ["doc3", "doc4", "nope"] })
    assert.equal(prep.status, 200)

    const info = await prep.json()
    assert.match(info.url, /^\/documents\/download-zip\/[A-Za-z0-9_-]{43}$/)
    assert.equal(info.fileCount, 2)
    assert.equal(info.unavailableCount, 1)
    assert.match(info.fileName, new RegExp(`^Makphalt-Documents-${DATE}\\.zip$`))

    const token = info.url.split("/").pop()
    const first = await fetch(`${baseUrl}/zip/${token}`)
    assert.equal(first.status, 200)
    const zip = await readZip(first)
    assert.deepEqual(Object.keys(zip.files).sort(), [
      "TDS 03.pdf",
      "TDS 04.pdf",
      "_manifest.txt",
    ])

    const second = await fetch(`${baseUrl}/zip/${token}`)
    assert.equal(second.status, 410)
    assert.match(await second.text(), /expired/)
  })

  test("prepare returns errors as JSON before any download starts", async () => {
    db.documents[0].size = 6n * 1024n * 1024n
    const res = await post("/zip/prepare", { documentIds: ["doc0"] })
    assert.equal(res.status, 413)
  })

  test("unknown tokens get the expired page", async () => {
    const res = await fetch(`${baseUrl}/zip/not-a-real-token`)
    assert.equal(res.status, 410)
    assert.match(res.headers.get("content-type") ?? "", /text\/html/)
  })
})

describe("zip naming helpers", () => {
  test("displayFileName adds the stored extension once", async () => {
    const { displayFileName } = await import("../src/utils/zipNames.js")
    assert.equal(displayFileName("VG-30 TDS", "a.pdf"), "VG-30 TDS.pdf")
    assert.equal(displayFileName("Prices.XLSX", "b.xlsx"), "Prices.XLSX")
    assert.equal(displayFileName("  ", "c.pdf"), "c.pdf")
    assert.equal(displayFileName("A/B\\C", "d.pdf"), "A-B-C.pdf")
  })

  test("safeZipEntryName strips unsafe characters and numbers collisions", async () => {
    const { safeZipEntryName } = await import("../src/utils/zipNames.js")
    const used = new Set<string>()
    assert.equal(safeZipEntryName("", 'a:b*?"c.pdf', used), "a_b___c.pdf")
    assert.equal(safeZipEntryName("", "x.pdf", used), "x.pdf")
    assert.equal(safeZipEntryName("", "X.pdf", used), "X (2).pdf")
    assert.equal(safeZipEntryName("", "x.pdf", used), "x (3).pdf")
    assert.equal(safeZipEntryName("A/B", "x.pdf", used), "A/B/x.pdf")
  })

  test("zipArchiveName uses the India date and a safe label", async () => {
    const { zipArchiveName } = await import("../src/utils/zipNames.js")
    // 20:00 UTC on 14 Dec is already 15 Dec in India.
    const at = new Date("2026-12-14T20:00:00Z")
    assert.equal(zipArchiveName(undefined, at), "Makphalt-Documents-2026-12-15.zip")
    assert.equal(zipArchiveName('PO: "Acme"', at), "Makphalt-PO Acme-2026-12-15.zip")
    assert.equal(zipArchiveName("  ", at), "Makphalt-Documents-2026-12-15.zip")
  })
})
