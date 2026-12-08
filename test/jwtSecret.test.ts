import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { validateJwtSecret } from "../src/config/jwtSecret.js"

const STRONG = "a3f9c2e8b7d14f6a9e0c5b2d8f7a1e4c6b9d2f8a"

describe("validateJwtSecret", () => {
  test("missing secret is fatal in development and production", () => {
    for (const prod of [false, true]) {
      const r = validateJwtSecret(undefined, prod)
      assert.equal(r.problem, "JWT_SECRET is not set")
      assert.equal(r.fatal, true)
    }
    assert.equal(validateJwtSecret("   ", false).fatal, true)
  })

  test("short secret: fatal in production, warning in development", () => {
    const prod = validateJwtSecret("short-secret", true)
    assert.match(prod.problem ?? "", /at least 32/)
    assert.equal(prod.fatal, true)

    const dev = validateJwtSecret("short-secret", false)
    assert.equal(dev.fatal, false)
    assert.ok(dev.problem)
  })

  test("placeholder values are rejected in production", () => {
    const r = validateJwtSecret(
      "paste-a-long-random-string-here-at-least-32-chars",
      true,
    )
    assert.equal(r.problem, "JWT_SECRET is still a placeholder value")
    assert.equal(r.fatal, true)
  })

  test("strong secret passes and is trimmed", () => {
    const r = validateJwtSecret(`  ${STRONG}\n`, true)
    assert.equal(r.problem, null)
    assert.equal(r.fatal, false)
    assert.equal(r.value, STRONG)
  })
})
