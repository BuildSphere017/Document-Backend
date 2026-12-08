/**
 * Pure helpers for streamed AI answers:
 *  - follow-up questions are appended by the model after a marker line and
 *    must be cut out of the visible answer (also while streaming);
 *  - parsing provider SSE / NDJSON streams;
 *  - encoding our own Server-Sent Events.
 */

/** The model writes this line, then up to 3 follow-up questions. */
export const FOLLOWUP_MARKER = "<<<FOLLOWUPS>>>"

const MAX_FOLLOWUPS = 3

/** Turn the text after the marker into clean follow-up questions. */
export function parseFollowupLines(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []

  for (const line of raw.split(/\r?\n/)) {
    const clean = line
      .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
      .replace(/^["“]|["”]$/g, "")
      .trim()

    if (clean.length < 4 || clean.length > 160) continue
    if (clean.includes(FOLLOWUP_MARKER)) continue

    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)

    if (out.length >= MAX_FOLLOWUPS) break
  }

  return out
}

/** Split a complete model reply into the visible answer and follow-ups. */
export function splitFollowups(text: string): { answer: string; followups: string[] } {
  const index = text.indexOf(FOLLOWUP_MARKER)
  if (index === -1) return { answer: text.trim(), followups: [] }

  return {
    answer: text.slice(0, index).trim(),
    followups: parseFollowupLines(text.slice(index + FOLLOWUP_MARKER.length)),
  }
}

/**
 * Streaming version of splitFollowups. `push` returns only the text that is
 * safe to show; a possible partial marker at the end is held back until the
 * next chunk shows whether it really is the marker.
 */
export class FollowupStreamSplitter {
  private pending = ""
  private tail = ""
  private inFollowups = false
  private answer = ""

  push(chunk: string): string {
    if (this.inFollowups) {
      this.tail += chunk
      return ""
    }

    const text = this.pending + chunk
    const index = text.indexOf(FOLLOWUP_MARKER)

    if (index !== -1) {
      this.inFollowups = true
      this.tail = text.slice(index + FOLLOWUP_MARKER.length)
      this.pending = ""
      return this.emit(text.slice(0, index))
    }

    // Hold back the longest suffix that could be the start of the marker.
    let keep = 0
    for (let n = Math.min(FOLLOWUP_MARKER.length - 1, text.length); n > 0; n--) {
      if (FOLLOWUP_MARKER.startsWith(text.slice(-n))) {
        keep = n
        break
      }
    }

    this.pending = text.slice(text.length - keep)
    return this.emit(text.slice(0, text.length - keep))
  }

  /** Call once the stream ends. Returns any held-back text and the follow-ups. */
  finish(): { rest: string; followups: string[]; answer: string } {
    const rest = this.inFollowups ? "" : this.emit(this.pending)
    this.pending = ""

    return {
      rest,
      followups: this.inFollowups ? parseFollowupLines(this.tail) : [],
      answer: this.answer.trim(),
    }
  }

  private emit(text: string): string {
    this.answer += text
    return text
  }
}

/**
 * Incremental parser for a provider's SSE body (`data: {...}` lines).
 * Calls `onData` with each complete data payload (multi-line data joined).
 */
export function createSseParser(onData: (data: string) => void) {
  let buffer = ""
  let dataLines: string[] = []

  const dispatch = () => {
    if (dataLines.length) onData(dataLines.join("\n"))
    dataLines = []
  }

  return {
    push(chunk: string) {
      buffer += chunk
      let newline: number

      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "")
        buffer = buffer.slice(newline + 1)

        if (line === "") dispatch()
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
        // event:, id:, retry: and comments are not needed here.
      }
    },
    end() {
      if (buffer.trim().startsWith("data:")) {
        dataLines.push(buffer.trim().slice(5).replace(/^ /, ""))
      }
      buffer = ""
      dispatch()
    },
  }
}

/** Incremental parser for newline-delimited JSON (Ollama streaming). */
export function createNdjsonParser(onLine: (line: string) => void) {
  let buffer = ""

  return {
    push(chunk: string) {
      buffer += chunk
      let newline: number
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) onLine(line)
      }
    },
    end() {
      const line = buffer.trim()
      buffer = ""
      if (line) onLine(line)
    },
  }
}

/** Encode one Server-Sent Event for our own /ai/chat/stream endpoint. */
export function encodeSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}
