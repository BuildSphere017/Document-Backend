import { z } from "zod"

export const aiSearchSchema = z.object({
  query: z.string().trim().min(1, "Enter a search query").max(500),
})

export const aiChatSchema = z.object({
  question: z.string().trim().min(1, "Enter a question").max(2000),
  documentId: z.string().optional(),
  /** Recent turns (oldest first) so follow-up questions can be understood. */
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(4000),
      })
    )
    .max(10)
    .optional(),
})

export const aiFeedbackSchema = z.object({
  rating: z.enum(["up", "down"]),
  question: z.string().trim().min(1).max(2000),
  answer: z.string().max(20000),
  comment: z.string().trim().max(1000).optional(),
  sources: z
    .array(
      z.object({
        documentId: z.string().max(100),
        title: z.string().max(300),
        page: z.number().int().nullable().optional(),
      })
    )
    .max(20)
    .optional(),
})

export type AiSearchInput = z.infer<typeof aiSearchSchema>
export type AiChatInput = z.infer<typeof aiChatSchema>
export type AiFeedbackInput = z.infer<typeof aiFeedbackSchema>
