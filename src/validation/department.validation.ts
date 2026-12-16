import { z } from "zod"

const hexColor = z.string().regex(/^#([0-9a-fA-F]{6})$/, "Color must be a hex value")

/** Unknown keys (id, _count, …) sent by the client are stripped. */
export const createDepartmentSchema = z.object({
  name: z.string().trim().min(1, "Department name is required").max(100),
  description: z
    .string()
    .trim()
    .max(500)
    .nullish()
    .transform((v) => v || undefined),
  color: hexColor.optional(),
})

export const updateDepartmentSchema = z.object({
  name: z.string().trim().min(1, "Department name is required").max(100).optional(),
  // "" or null clears the description.
  description: z
    .string()
    .trim()
    .max(500)
    .nullish()
    .transform((v) => (v === undefined ? undefined : v || null)),
  color: hexColor.optional(),
})

export type CreateDepartmentInput = z.infer<typeof createDepartmentSchema>
export type UpdateDepartmentInput = z.infer<typeof updateDepartmentSchema>
