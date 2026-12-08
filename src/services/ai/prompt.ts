import type { ChunkHit } from "./shared.js"

/**
 * Build grouped context for Gemini.
 *
 * Multiple chunks from the same document
 * are grouped together.
 */
export function buildContext(
  hits: ChunkHit[],
  maxDocuments = 8,
  maxChunksPerDocument = 3,
  /** Optional one-line key details per document id (party, ref, amount…). */
  docNotes?: Map<string, string>
): {
  context: string
  citations: Array<{
    ref: number
    documentId: string
    title: string
    page: number | null
    snippet: string
  }>
} {
  const groups =
    new Map<
      string,
      {
        first: ChunkHit
        chunks: ChunkHit[]
      }
    >()

  for (const hit of hits) {
    if (
      !groups.has(
        hit.documentId
      )
    ) {
      if (
        groups.size >=
        maxDocuments
      ) {
        continue
      }

      groups.set(
        hit.documentId,
        {
          first: hit,
          chunks: [],
        }
      )
    }

    const group =
      groups.get(
        hit.documentId
      )!

    if (
      group.chunks.length <
      maxChunksPerDocument
    ) {
      group.chunks.push(
        hit
      )
    }
  }

  const groupArray =
    [...groups.values()]

  const context =
    groupArray
      .map(
        (group, index) => {
          const content =
            group.chunks
              .map(
                (chunk) =>
                  chunk.content
              )
              .join(
                "\n\n---\n\n"
              )

          const note = docNotes?.get(group.first.documentId)

          return `[${index + 1}] Document: "${group.first.title}"${
            group.first.page
              ? ` | Page ${group.first.page}`
              : ""
          }${note ? `\nKey details: ${note}` : ""}\n\n${content}`
        }
      )
      .join(
        "\n\n====================\n\n"
      )

  const citations =
    groupArray.map(
      (group, index) => ({
        ref: index + 1,
        documentId:
          group.first.documentId,
        title:
          group.first.title,
        page:
          group.first.page,
        snippet:
          group.chunks[0]
            ?.content
            ?.slice(
              0,
              500
            ) ?? "",
      })
    )

  return {
    context,
    citations,
  }
}
