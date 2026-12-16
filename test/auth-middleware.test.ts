import { test, describe, before } from "node:test"
import assert from "node:assert/strict"
import jwt from "jsonwebtoken"

/*
 * Tests the token-revocation rule in `authenticate` using Bearer tokens and
 * a fake Prisma client injected through the global singleton.
 */
process.env.NODE_ENV = "test"
process.env.JWT_SECRET ??= "test-secret-0123456789abcdef0123456789abcdef"

const users: Record<string, { tokenVersion: number; status: string }> = {
  u1: { tokenVersion: 3, status: "ACTIVE" },
  disabled: { tokenVersion: 0, status: "DISABLED" },
}

;(globalThis as { prisma?: unknown }).prisma = {
  user: {
    async findFirst({ where }: { where: { id: string; status: string } }) {
      const u = users[where.id]
      if (!u || u.status !== where.status) return null
      return {
        id: where.id,
        role: "SALES",
        fullName: "Test User",
        username: where.id,
        department: null,
        tokenVersion: u.tokenVersion,
        dept: null,
      }
    },
  },
}

let authenticate: typeof import("../src/middleware/auth.middleware.js").authenticate
let secret: string

before(async () => {
  ;({ authenticate } = await import("../src/middleware/auth.middleware.js"))
  ;({ env: { jwtSecret: secret } } = await import("../src/config/env.js"))
})

type Result = { error?: { statusCode?: number; message?: string }; user?: unknown }

function run(token: string | undefined): Promise<Result> {
  const req = {
    method: "GET",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    cookies: {},
    get: () => undefined,
  } as never
  const r = req as { user?: unknown }

  return new Promise((resolve) => {
    void authenticate(req, {} as never, (err?: unknown) =>
      resolve(err ? { error: err as Result["error"] } : { user: r.user }),
    )
  })
}

const sign = (sub: string, tv?: number, opts: jwt.SignOptions = {}) =>
  jwt.sign({ sub, role: "SALES", ...(tv === undefined ? {} : { tv }) }, secret, {
    expiresIn: "1h",
    ...opts,
  })

describe("authenticate (Bearer)", () => {
  test("accepts a token whose version matches the user", async () => {
    const r = await run(sign("u1", 3))
    assert.equal(r.error, undefined)
    assert.equal((r.user as { id: string }).id, "u1")
  })

  test("rejects a token from before logout / password change (older tv)", async () => {
    const r = await run(sign("u1", 2))
    assert.equal(r.error?.statusCode, 401)
    assert.match(r.error?.message ?? "", /sign in again/i)
  })

  test("a token without tv counts as version 0", async () => {
    const r = await run(sign("u1"))
    assert.equal(r.error?.statusCode, 401)
  })

  test("rejects disabled or unknown users", async () => {
    assert.equal((await run(sign("disabled", 0))).error?.statusCode, 401)
    assert.equal((await run(sign("ghost", 0))).error?.statusCode, 401)
  })

  test("rejects missing, forged and expired tokens", async () => {
    assert.equal((await run(undefined)).error?.statusCode, 401)

    const forged = jwt.sign({ sub: "u1", role: "ADMIN", tv: 3 }, "not-the-real-secret-0123456789abcdef")
    assert.equal((await run(forged)).error?.statusCode, 401)

    const expired = sign("u1", 3, { expiresIn: -10 })
    assert.equal((await run(expired)).error?.statusCode, 401)
  })
})

describe("authorizeDocumentUpload (admin only)", () => {
  const run = async (user: unknown) => {
    const { authorizeDocumentUpload } = await import("../src/middleware/auth.middleware.js")
    let passed: unknown = "not called"
    authorizeDocumentUpload({ user } as never, {} as never, (err?: unknown) => {
      passed = err
    })
    return passed as { statusCode?: number } | undefined
  }

  test("allows ADMIN", async () => {
    assert.equal(await run({ id: "a", role: "ADMIN", department: null }), undefined)
  })

  test("rejects CRM-department and other non-admin users with 403", async () => {
    for (const user of [
      { id: "c", role: "SALES", department: "CRM" },
      { id: "m", role: "MANAGER", department: "CRM" },
      { id: "s", role: "SALES", department: null },
    ]) {
      assert.equal((await run(user))?.statusCode, 403)
    }
  })

  test("rejects a missing user with 401", async () => {
    assert.equal((await run(undefined))?.statusCode, 401)
  })
})
