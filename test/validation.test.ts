import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { createShareSchema } from "../src/validation/document.validation.js"
import {
  createFolderSchema,
  moveDocumentSchema,
  moveFolderSchema,
  renameFolderSchema,
} from "../src/validation/folder.validation.js"
import {
  createDepartmentSchema,
  updateDepartmentSchema,
} from "../src/validation/department.validation.js"
import { updateCategoryAccessSchema } from "../src/validation/user.validation.js"

describe("createShareSchema", () => {
  test("expiry defaults to 7 days when omitted", () => {
    assert.equal(createShareSchema.parse({}).expiresInHours, 168)
  })

  test("keeps an explicit expiry and enforces the 1-year max", () => {
    assert.equal(createShareSchema.parse({ expiresInHours: 24 }).expiresInHours, 24)
    assert.equal(createShareSchema.safeParse({ expiresInHours: 8761 }).success, false)
    assert.equal(createShareSchema.safeParse({ expiresInHours: 0 }).success, false)
  })
})

describe("folder schemas", () => {
  test("create trims the name and maps a missing / empty parent to root", () => {
    assert.deepEqual(createFolderSchema.parse({ name: "  Invoices " }), {
      name: "Invoices",
      parentId: null,
    })
    assert.deepEqual(createFolderSchema.parse({ name: "A", parentId: "" }), {
      name: "A",
      parentId: null,
    })
    assert.equal(createFolderSchema.parse({ name: "A", parentId: "f1" }).parentId, "f1")
  })

  test("rejects blank, non-string and over-long names", () => {
    assert.equal(createFolderSchema.safeParse({ name: "   " }).success, false)
    assert.equal(createFolderSchema.safeParse({ name: 42 }).success, false)
    assert.equal(renameFolderSchema.safeParse({ name: "x".repeat(121) }).success, false)
    assert.equal(renameFolderSchema.safeParse({}).success, false)
  })

  test("move accepts null (root) and rejects non-strings", () => {
    assert.equal(moveFolderSchema.parse({ parentId: null }).parentId, null)
    assert.equal(moveFolderSchema.safeParse({ parentId: 5 }).success, false)
    assert.equal(moveDocumentSchema.parse({ folderId: "f2" }).folderId, "f2")
    assert.equal(moveDocumentSchema.parse({}).folderId, null)
  })
})

describe("department schemas", () => {
  test("strips unknown keys so they never reach Prisma", () => {
    const parsed = updateDepartmentSchema.parse({
      id: "evil",
      _count: { users: 3 },
      createdAt: "x",
      name: "Sales",
      color: "#2563EB",
    })
    assert.deepEqual(parsed, { name: "Sales", color: "#2563EB" })
  })

  test("validates name and colour", () => {
    assert.equal(createDepartmentSchema.safeParse({ name: "" }).success, false)
    assert.equal(createDepartmentSchema.safeParse({ name: "CRM", color: "red" }).success, false)
    assert.equal(createDepartmentSchema.parse({ name: " CRM " }).name, "CRM")
  })

  test("update: empty / null description clears it, missing leaves it", () => {
    assert.equal(updateDepartmentSchema.parse({ description: "" }).description, null)
    assert.equal(updateDepartmentSchema.parse({ description: null }).description, null)
    assert.equal(updateDepartmentSchema.parse({}).description, undefined)
  })
})

describe("updateCategoryAccessSchema", () => {
  test("requires an array of id strings", () => {
    assert.deepEqual(updateCategoryAccessSchema.parse({ categoryIds: ["a", "b"] }), {
      categoryIds: ["a", "b"],
    })
    assert.equal(updateCategoryAccessSchema.safeParse({}).success, false)
    assert.equal(updateCategoryAccessSchema.safeParse({ categoryIds: "a" }).success, false)
    assert.equal(updateCategoryAccessSchema.safeParse({ categoryIds: [1] }).success, false)
  })
})
