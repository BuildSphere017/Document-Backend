import { z } from "zod"

export const uploadDocumentSchema = z.object({
  title: z.string().min(1, "Title is required"),
  keyword: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
  categoryId: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
  folderId: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
  description: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
})

/** YYYY-MM-DD date query param. */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), "Invalid date")

export const listDocumentsSchema = z.object({
  q: z.string().optional(),
  categoryId: z.string().optional(),
  folderId: z.string().optional(),
  tagId: z.string().optional(),
  pinned: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  fileType: z
    .enum(["PDF", "DOCX", "XLSX", "PPT", "IMAGE", "VIDEO", "ZIP", "OTHER"])
    .optional(),
  status: z.enum(["PROCESSING", "READY", "FAILED"]).optional(),
  // Structured key fields (see src/ai/fields.ts).
  docKind: z
    .enum(["PO", "INVOICE", "TDS", "APPROVAL", "QUOTATION", "LETTER", "OTHER"])
    .optional(),
  party: z.string().trim().min(1).max(200).optional(),
  referenceNumber: z.string().trim().min(1).max(120).optional(),
  dateFrom: isoDate.optional(),
  dateTo: isoDate.optional(),
  amountMin: z.coerce.number().min(0).optional(),
  amountMax: z.coerce.number().min(0).optional(),
  sortBy: z
    .enum([
      "title",
      "createdAt",
      "size",
      "fileType",
      "status",
      "category",
      "folder",
      "uploadedBy",
      "documentDate",
      "amount",
      "partyName",
    ])
    .optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
})

export const createShareSchema = z.object({
  password: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
  expiresInHours: z.coerce.number().int().min(1).max(8760).optional(),
  maxViews: z.coerce.number().int().min(1).optional(),
})

export const bulkUploadSchema = z.object({
  categoryId: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
  folderId: z.string().optional().or(z.literal("")).transform((v) => v || undefined),
})

export const setTagsSchema = z.object({
  tags: z.array(z.string().trim().min(1).max(50)).max(30),
})

export type UploadDocumentInput = z.infer<typeof uploadDocumentSchema>
export type ListDocumentsInput = z.infer<typeof listDocumentsSchema>
