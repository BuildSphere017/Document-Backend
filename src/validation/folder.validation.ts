import { z } from "zod"

const folderName = z
  .string()
  .trim()
  .min(1, "Folder name is required")
  .max(120, "Folder name must be at most 120 characters")

/** Optional folder id; "" and null both mean "root". */
const optionalFolderId = z
  .string()
  .trim()
  .max(64)
  .nullish()
  .transform((v) => v || null)

export const createFolderSchema = z.object({
  name: folderName,
  parentId: optionalFolderId,
})

export const renameFolderSchema = z.object({
  name: folderName,
})

export const moveFolderSchema = z.object({
  parentId: optionalFolderId,
})

export const moveDocumentSchema = z.object({
  folderId: optionalFolderId,
})
