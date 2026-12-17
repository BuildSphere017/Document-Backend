import { prisma } from "../../config/prisma.js"
import { getAIProvider } from "../../ai/ai.provider.js"
import { activityService } from "../activity.service.js"
import { ApiError } from "../../utils/ApiError.js"
import type { Role } from "@prisma/client"
import { logSnippet } from "./shared.js"
import type { ChunkHit } from "./shared.js"
import {
  isFetchRequest,
  extractQueryIntent,
  satisfiesQueryIntent,
  preferTitledSubjectMatches,
  parseListRequest,
} from "./intent.js"
import { findListDocuments, formatListAnswer, listResultCards } from "./list.js"
import { tidyStoredSummary } from "../../utils/text.js"
import { retrieve, chunksForDocs, retrieveWithinDocs } from "./retrieval.js"
import { visibleCategoryIds } from "../access.js"
import { keywordMatch } from "./keyword.js"
import { isStrongDocumentMatch, dedupeChunks, dedupeByDoc, makeAIResults } from "./ranking.js"
import { buildContext } from "./prompt.js"
import { hybridRetrieve, keyDetailsFor, keywordDocsToHits } from "./hybrid.js"
import { rerankHits } from "./rerank.js"
import { recentHistory, standaloneQuery } from "./followup.js"
import { retrievalQuery } from "./language.js"
import type { ChatTurn } from "./followup.js"
import { FOLLOWUP_MARKER, FollowupStreamSplitter, splitFollowups } from "./stream.js"
import type { AiFeedbackInput } from "../../validation/ai.validation.js"

type Citation = ReturnType<typeof buildContext>["citations"][number]
type Results = ReturnType<typeof makeAIResults>

export interface ChatAnswer {
  answer: string
  citations: Citation[]
  results: Results
  followups: string[]
}

type PreparedChat =
  | ({ kind: "final" } & ChatAnswer)
  | {
      kind: "llm"
      systemPrompt: string
      userPrompt: string
      citations: Citation[]
      results: Results
      relevantHits: ChunkHit[]
      log: () => Promise<void>
    }

export type ChatStreamEvent =
  | { type: "sources"; citations: Citation[]; results: Results }
  | { type: "delta"; text: string }
  | { type: "followups"; items: string[] }
  | { type: "done"; answer: string }

function withoutKind(prepared: { kind: "final" } & ChatAnswer): ChatAnswer {
  const { kind: _kind, ...answer } = prepared
  return answer
}

/**
 * When the provider fails: a rate limit still returns the matching document
 * names; anything else becomes a safe 502 (never the raw provider error).
 */
function handleProviderError(
  error: any,
  prepared: Extract<PreparedChat, { kind: "llm" }>
): ChatAnswer {
  // Log only the message: raw axios errors include API-key headers.
  console.error("[ai:chat] provider error:", error?.message ?? String(error))

  if (error?.response?.status === 429) {
    const names = dedupeByDoc(prepared.relevantHits)
      .slice(0, 6)
      .map((hit) => `• ${hit.title}`)
      .join("\n")

    return {
      answer: `I found relevant information in these documents:\n\n${names}\n\nAI summarization is temporarily unavailable because the AI provider is rate-limited. The documents are available below.`,
      citations: prepared.citations,
      results: prepared.results,
      followups: [],
    }
  }

  throw new ApiError(502, "The AI service is temporarily unavailable. Please try again.")
}

/**
 * Main AI service.
 */
/**
 * Read-only ranked document search (no activity / history writes).
 * Used by aiService.search and the evaluation runner.
 */
export async function rankedSearch(query: string, userId: string, role: Role, limit = 10) {
  // Hinglish / Hindi filler removed, domain words mapped, Devanagari translated.
  // Permissions are looked up once and shared by every retriever.
  const [searchText, allowed] = await Promise.all([
    retrievalQuery(query),
    visibleCategoryIds(userId, role),
  ])

  // Keyword match feeds one of the fused lists; the other retrievers run
  // in parallel with it.
  const keywordDocsPromise = keywordMatch(searchText, userId, role, allowed)
  const keywordHitsPromise = keywordDocsPromise.then((docs) =>
    keywordDocsToHits(searchText, userId, role, docs, 8, allowed)
  )

  const { hits, semanticHits } = await hybridRetrieve(searchText, userId, role, {
    keywordHits: keywordHitsPromise,
    limit: 30,
    allowed,
  })

  return makeAIResults(hits, semanticHits, await keywordDocsPromise, limit)
}

export const aiService = {
  /**
   * AI document search endpoint.
   */
  async search(
    query: string,
    userId: string,
    role: Role,
    actorName: string
  ) {
    if (!query.trim()) {
      throw ApiError.badRequest(
        "Enter a search query"
      )
    }

    const results = await rankedSearch(query, userId, role)

    await activityService.log({
      action: "AI_SEARCH",
      actorName,
      userId,
      meta: {
        query,
        results:
          results.length,
      },
    })

    await prisma.searchHistory
      .create({
        data: {
          userId,
          query,
          mode: "ai",
          results:
            results.length,
        },
      })
      .catch(() => {})

    return {
      query,
      results,
    }
  },

  /**
   * Shared first half of chat / chatStream: retrieval, ranking and the
   * prompt. Returns either a finished answer (document fetch, nothing found)
   * or everything needed to ask the LLM.
   */
  async prepareChat(
    question: string,
    userId: string,
    role: Role,
    actorName: string,
    documentId?: string,
    history?: ChatTurn[],
    /** Client disconnect: stops the rewrite / translate / rerank LLM calls. */
    signal?: AbortSignal
  ): Promise<PreparedChat> {
    if (!question.trim()) {
      throw ApiError.badRequest(
        "Enter a question"
      )
    }

    /*
     * Several documents at once ("tds of\n1. a\n2. b …"): each item is
     * searched on its own and the answer lists what was and wasn't found.
     */
    const list = documentId ? null : parseListRequest(question)
    if (list && (list.typeTerms.length > 0 || isFetchRequest(question))) {
      const allowedForList = await visibleCategoryIds(userId, role)
      const perItem = await findListDocuments(list, userId, role, allowedForList, signal)
      const foundCount = perItem.filter((r) => r.documents.length > 0).length

      console.log(
        `[ai:chat] list request: ${list.items.length} items, ${foundCount} found`
      )

      await activityService.log({
        action: "AI_SEARCH",
        actorName,
        userId,
        meta: {
          question: logSnippet(question, 200),
          mode: "fetch-list",
          items: list.items.length,
          results: foundCount,
        },
      })

      return {
        kind: "final",
        answer: formatListAnswer(list, perItem),
        citations: [],
        results: listResultCards(perItem),
        followups: [],
      }
    }

    /*
     * Follow-ups ("and its drying time?") are rewritten into a standalone
     * query for retrieval. The original question still goes to the answer.
     */
    const recent = recentHistory(history)

    // Permissions are looked up once and shared by every retriever.
    const [searchQuery, allowed] = await Promise.all([
      standaloneQuery(question, recent, signal),
      visibleCategoryIds(userId, role),
    ])
    signal?.throwIfAborted()

    /*
     * Hinglish / Hindi: drop filler words, map domain terms and translate
     * Devanagari for retrieval only. Fetch detection and reranking keep the
     * user's own wording, and the answer stays in the user's language.
     */
    const retrievalText = await retrievalQuery(searchQuery, signal)
    signal?.throwIfAborted()

    const fetchMode =
      isFetchRequest(
        searchQuery
      ) && !documentId

    console.log(
      `[ai:chat] question="${logSnippet(question)}" fetchMode=${fetchMode}${
        searchQuery !== question ? ` rewritten="${logSnippet(searchQuery)}"` : ""
      }`
    )

    /*
     * Keyword match (scoped to one document when asked about it;
     * permission checks still apply inside).
     */
    const keywordDocsPromise = keywordMatch(
      retrievalText,
      userId,
      role,
      allowed
    ).then((docs) =>
      documentId ? docs.filter((doc) => doc.id === documentId) : docs
    )

    /*
     * DOCUMENT / FILE REQUEST
     */
    if (fetchMode) {
      // Independent: keyword match and vector search run in parallel.
      const [keywordDocs, semanticHits] = await Promise.all([
        keywordDocsPromise,
        retrieve(
          retrievalText,
          userId,
          role,
          24,
          allowed
        ),
      ])

      const queryIntent =
        extractQueryIntent(retrievalText)

      console.log(
        "[ai:intent]",
        JSON.stringify(queryIntent)
      )

      // "TDS of MAK PREMIX": when some documents carry the product in
      // their title, drop TDSs of other products that only mention it.
      const strongDocuments = preferTitledSubjectMatches(
        keywordDocs.filter(
          (document) => {
            if (!isStrongDocumentMatch(document)) {
              return false
            }

            return satisfiesQueryIntent(
              document,
              queryIntent,
              retrievalText
            )
          }
        ),
        queryIntent
      )

      /*
       * Do not use semantic-only results
       * for strict document retrieval.
       *
       * This prevents unrelated documents
       * from appearing as requested files.
       */
      if (
        strongDocuments.length === 0
      ) {
        await activityService.log({
          action: "AI_SEARCH",
          actorName,
          userId,
          meta: {
            question,
            mode: "fetch",
            results: 0,
          },
        })

        return {
          kind: "final",
          answer:
            "I couldn't find an exact matching document in your library. The requested document may not be uploaded or its content may not have been indexed yet.",
          citations: [],
          results: [],
          followups: [],
        }
      }

      /*
       * Limit the number of returned documents.
       */
      const selectedDocuments =
        strongDocuments.slice(
          0,
          8
        )

      const selectedIds =
        selectedDocuments.map(
          (document) =>
            document.id
        )

      /*
       * Get relevant chunks inside ONLY
       * the selected documents.
       */
      const targetedChunks =
        await retrieveWithinDocs(
          retrievalText,
          userId,
          role,
          selectedIds,
          24,
          allowed
        )

      /*
       * If semantic retrieval cannot find
       * chunks inside a selected document,
       * use its first chunks as fallback.
       */
      const targetedDocumentIds =
        new Set(
          targetedChunks.map(
            (chunk) =>
              chunk.documentId
          )
        )

      const missingIds =
        selectedIds.filter(
          (id) =>
            !targetedDocumentIds.has(
              id
            )
        )

      const fallbackChunks =
        await chunksForDocs(
          missingIds,
          3
        )

      const sourceHits =
        dedupeChunks([
          ...targetedChunks,
          ...fallbackChunks,
        ])

      const grouped =
        buildContext(
          sourceHits,
          8,
          3
        )

      /*
       * IMPORTANT:
       *
       * Restore the frontend-compatible
       * results array.
       *
       * This is what allows the frontend
       * to render the actual document cards.
       */
      const documentHits =
        selectedDocuments.map(
          (document) => {
            const matchingChunk =
              sourceHits.find(
                (chunk) =>
                  chunk.documentId ===
                  document.id
              )

            return {
              chunkId:
                matchingChunk?.chunkId ??
                `document-${document.id}`,
              documentId:
                document.id,
              content:
                matchingChunk?.content ??
                document.summary ??
                document.description ??
                "",
              page:
                matchingChunk?.page ??
                null,
              distance:
                matchingChunk?.distance ??
                0.5,
              title:
                document.title,
              fileName:
                document.fileName,
              fileType:
                String(
                  document.fileType
                ),
              categoryId:
                null,
            } satisfies ChunkHit
          }
        )

      const results =
        makeAIResults(
          documentHits,
          semanticHits,
          keywordDocs,
          8
        )

      const answer =
        selectedDocuments
          .map(
            (document) => {
              // Older summaries were cut mid-sentence at 1200 chars.
              const summary = tidyStoredSummary(
                document.summary ||
                document.description
              )

              return summary
                ? `• ${document.title} — ${summary}`
                : `• ${document.title}`
            }
          )
          .join("\n")

      await activityService.log({
        action: "AI_SEARCH",
        actorName,
        userId,
        meta: {
          question,
          mode: "fetch",
          results:
            selectedDocuments.length,
        },
      })

      return {
        kind: "final",
        followups: [],
        answer:
          `I found ${selectedDocuments.length} matching document${
            selectedDocuments.length ===
            1
              ? ""
              : "s"
          }:\n\n${answer}\n\nThe matching document${
            selectedDocuments.length ===
            1
              ? " is"
              : "s are"
          } available below.`,

        /*
         * Citation data is retained for
         * AI/source references.
         */
        citations:
          grouped.citations,

        /*
         * Frontend document cards use this.
         */
        results,
      }
    }

    /*
     * NORMAL QUESTION MODE
     *
     * Example:
     *
     * "What is the shelf life of MAK Premix?"
     */
    /*
     * Hybrid retrieval: vector + keyword + full-text + fuzzy title,
     * fused with Reciprocal Rank Fusion (see hybrid.ts).
     */
    // Keyword hits are only needed for fusion: the other retrievers start
    // in parallel with keyword matching.
    const keywordHitsPromise = keywordDocsPromise.then((docs) =>
      keywordDocsToHits(
        retrievalText,
        userId,
        role,
        docs,
        8,
        allowed
      )
    )

    const { hits: fusedHits, semanticHits } = await hybridRetrieve(
      retrievalText,
      userId,
      role,
      {
        keywordHits: keywordHitsPromise,
        documentIds: documentId ? [documentId] : undefined,
        limit: 30,
        allowed,
      }
    )

    const keywordDocs = await keywordDocsPromise
    signal?.throwIfAborted()

    /*
     * Second stage: the LLM keeps the passages that actually answer
     * the question (skipped when disabled or on failure).
     */
    const relevantHits = dedupeChunks(
      await rerankHits(searchQuery, fusedHits, 10, signal)
    )
    signal?.throwIfAborted()

    if (
      relevantHits.length === 0
    ) {
      await activityService.log({
        action: "AI_SEARCH",
        actorName,
        userId,
        meta: {
          question,
          mode: "chat",
          results: 0,
        },
      })

      return {
        kind: "final",
        answer:
          "I couldn't find relevant information in your document library. Please try rephrasing the question or make sure the relevant document has been uploaded and processed.",
        citations: [],
        results: [],
        followups: [],
      }
    }

    /*
     * Build grounded context.
     */
    // Extracted key fields (party, PO number, amount…) per source, if any.
    const keyDetails = await keyDetailsFor(
      [...new Set(relevantHits.map((hit) => hit.documentId))]
    )

    const {
      context,
      citations,
    } = buildContext(
      relevantHits,
      8,
      4,
      keyDetails
    )

    /*
     * Restore document results for the
     * frontend even for normal questions.
     */
    const results =
      makeAIResults(
        dedupeChunks([...relevantHits, ...fusedHits]),
        semanticHits,
        keywordDocs,
        10
      )

    /*
     * Earlier turns, so the answer understands follow-ups.
     */
    const conversation = recent.length
      ? `CONVERSATION SO FAR (context only — answer the latest question):\n\n${recent
          .map(
            (turn) =>
              `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content.slice(0, 600)}`
          )
          .join("\n")}\n\n`
      : ""

    /*
     * Grounded Gemini prompt.
     */
    const systemPrompt = `
You are the AI document assistant for the MAKPHALT company.

Your job is to answer questions using ONLY the document context supplied to you.

IMPORTANT RULES:

1. Use only the supplied document context.
2. Do not use outside knowledge.
3. Do not guess or invent facts.
4. If the answer is not present in the context, clearly say that the information was not found in the available documents.
5. Give a concise and useful answer.
6. When making a factual statement, cite the supporting source using [1], [2], etc.
7. Do not cite a document unless the supplied context actually supports the statement.
8. Do not combine unrelated documents simply because they mention the same company, product, person, or keyword.
9. Prefer the document/chunk that directly answers the question.
10. If documents disagree, clearly mention the disagreement rather than choosing a value yourself.
11. Never invent document names, page numbers, links, specifications, dates, test results, prices, certifications, or other facts.
12. The application will provide clickable document links separately.
13. Put each citation directly after the sentence it supports, for example: "The shelf life is 6 months [2]." Use only the numbers shown in the DOCUMENT CONTEXT headers.
14. Answer in the same language the user used (English, Hindi or Hinglish).
15. Format for easy reading: short paragraphs, and "- " bullet points for lists. Do not use Markdown headings, bold or tables.
16. "Key details" lines are automatically extracted metadata. Use them, but if they disagree with the document text, trust the document text.
17. Rows written as "a | b | c" come from tables: read each row as one record.

After the answer, write a line containing exactly ${FOLLOWUP_MARKER} and then 3 short follow-up questions the user might ask next, one per line, each answerable from these documents. Do not number them.
`

    return {
      kind: "llm",
      systemPrompt,
      userPrompt: `
${conversation}DOCUMENT CONTEXT:

${context}

USER QUESTION:

${question}
`,
      citations,
      results,
      relevantHits,
      log: () =>
        activityService.log({
          action: "AI_SEARCH",
          actorName,
          userId,
          meta: {
            question,
            mode: "chat",
            results: citations.length,
          },
        }),
    }
  },

  /**
   * AI chat (complete answer in one response).
   */
  async chat(
    question: string,
    userId: string,
    role: Role,
    actorName: string,
    documentId?: string,
    history?: ChatTurn[],
    /** Optional: abort the helper LLM calls when the client disconnects. */
    signal?: AbortSignal
  ): Promise<ChatAnswer> {
    const prepared = await aiService.prepareChat(question, userId, role, actorName, documentId, history, signal)
    if (prepared.kind === "final") return withoutKind(prepared)

    let raw: string
    try {
      raw = await getAIProvider().chat(prepared.systemPrompt, prepared.userPrompt)
    } catch (error: any) {
      return handleProviderError(error, prepared)
    }

    await prepared.log()

    const { answer, followups } = splitFollowups(raw)
    return {
      answer,
      citations: prepared.citations,
      results: prepared.results,
      followups,
    }
  },

  /**
   * AI chat streamed as events: sources first, then answer text as it is
   * generated, then follow-up questions. `emit` writes one event.
   */
  async chatStream(
    question: string,
    userId: string,
    role: Role,
    actorName: string,
    documentId: string | undefined,
    emit: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
    history?: ChatTurn[]
  ): Promise<void> {
    let prepared: PreparedChat
    try {
      prepared = await aiService.prepareChat(question, userId, role, actorName, documentId, history, signal)
    } catch (error) {
      // Client went away mid-retrieval: nothing to report.
      if (signal?.aborted) return
      throw error
    }
    if (signal?.aborted) return

    emit({ type: "sources", citations: prepared.citations, results: prepared.results })

    if (prepared.kind === "final") {
      emit({ type: "delta", text: prepared.answer })
      emit({ type: "done", answer: prepared.answer })
      return
    }

    const provider = getAIProvider()
    const splitter = new FollowupStreamSplitter()
    /** Some answer text already reached the client (or the splitter). */
    let partial = false
    const onDelta = (text: string) => {
      if (text) partial = true
      const visible = splitter.push(text)
      if (visible) emit({ type: "delta", text: visible })
    }

    try {
      if (provider.chatStream) {
        await provider.chatStream(prepared.systemPrompt, prepared.userPrompt, onDelta, signal)
      } else {
        onDelta(await provider.chat(prepared.systemPrompt, prepared.userPrompt))
      }
    } catch (error: any) {
      if (signal?.aborted) return

      // Part of the answer was already streamed: appending the "documents
      // found" fallback would glue two answers together. End the stream with
      // the protocol's error event instead (the controller writes it).
      if (partial) {
        console.error("[ai:chat] stream interrupted:", error?.message ?? String(error))
        throw new ApiError(502, "The answer was interrupted. Please try again.")
      }

      const fallback = handleProviderError(error, prepared)
      emit({ type: "delta", text: fallback.answer })
      emit({ type: "done", answer: fallback.answer })
      return
    }

    if (signal?.aborted) return

    const { rest, followups, answer } = splitter.finish()
    if (rest) emit({ type: "delta", text: rest })
    if (followups.length) emit({ type: "followups", items: followups })

    await prepared.log()
    emit({ type: "done", answer })
  },

  /**
   * Store a 👍 / 👎 on an answer so weak questions can be found and fixed.
   */
  async feedback(input: AiFeedbackInput, userId: string, actorName: string) {
    await activityService.log({
      action: "AI_FEEDBACK",
      actorName,
      userId,
      targetType: "AI_ANSWER",
      targetId: input.sources?.[0]?.documentId,
      targetTitle: input.sources?.[0]?.title,
      meta: {
        rating: input.rating,
        comment: input.comment?.slice(0, 1000) || undefined,
        question: input.question.slice(0, 1000),
        answer: input.answer.slice(0, 2000),
        sources: (input.sources ?? []).slice(0, 10),
      },
    })
  },
}
