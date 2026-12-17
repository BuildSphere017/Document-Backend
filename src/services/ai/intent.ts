import type { DocumentCandidate } from "./shared.js"

/**
 * Detect whether the user is requesting
 * an actual document/file.
 *
 * This is intentionally generic.
 *
 * We do NOT maintain a hardcoded list of
 * company document categories here.
 */
/** Hinglish / Hindi "show / send / need" verbs → the user wants the file. */
const HINGLISH_FETCH =
  /(^|[\s,.!?])(dikhao|dikha do|dikhado|dikhaiye|bhejo|bhej do|bhejdo|chahiye|chaiye|nikalo|nikal do|de do|dedo|lao|laao)(?=$|[\s,.!?])|दिखाओ|दिखाइए|भेजो|भेजिए|चाहिए|निकालो|दे दो/

/** Hinglish / Hindi question words → answer from content. */
const HINGLISH_QUESTION =
  /(^|[\s,.!?])(kya|kitna|kitni|kitne|kaise|kyu|kyun|kyon|kab|kahan|kaun|kon|konsa|kaunsa)(?=$|[\s,.!?])|क्या|कितना|कितनी|कितने|कैसे|क्यों|कब|कहाँ|कहां|कौन/

export function isFetchRequest(text: string): boolean {
  const q = text.trim().toLowerCase()

  if (HINGLISH_FETCH.test(q)) return true
  if (HINGLISH_QUESTION.test(q)) return false

  /*
   * Normal questions should be answered
   * from document content.
   */
  if (
    /^(what|how|why|when|where|which|does|is|are|can|should)\b/.test(
      q
    )
  ) {
    /*
     * "What documents do we have..."
     * is still a document search.
     */
    if (/^(what|which)\s+(documents?|files?)\b/.test(q)) {
      return true
    }

    return false
  }

  /*
   * Generic retrieval language.
   */
  return (
    /\b(give|show|get|find|fetch|send|share|open|download|need|want|bring|list)\b/.test(
      q
    ) ||
    /\b(report|document|file|certificate|datasheet|brochure|catalogue|catalog|specification|approval|invoice|quotation|purchase|order|warranty|manual|letter|form|statement|record|policy|agreement|contract)\b/.test(
      q
    )
  )
}


/**
 * Words that describe the user's request,
 * rather than the actual document subject.
 *
 * IMPORTANT:
 *
 * We intentionally keep meaningful words such as:
 *
 * test
 * report
 * certificate
 * approval
 * inspection
 * warranty
 * etc.
 */
export const STOPWORDS = new Set([
  "give",
  "show",
  "get",
  "find",
  "fetch",
  "send",
  "share",
  "open",
  "download",
  "need",
  "want",
  "bring",
  "please",

  "me",
  "my",
  "i",
  "we",
  "you",
  "your",
  "our",

  "the",
  "a",
  "an",

  "of",
  "for",
  "to",
  "from",
  "in",
  "on",
  "at",
  "with",
  "about",
  "regarding",
  "concerning",
  "related",

  "all",
  "every",
  "any",
  "some",

  "document",
  "documents",
  "doc",
  "docs",
  "file",
  "files",

  "can",
  "could",
  "would",
  "will",
])

/**
 * Normalize text for comparison.
 *
 * Unicode is retained so this can also work
 * with non-English document content.
 */
export function normalizeText(
  value: string | null | undefined
): string {
  return (value ?? "")
    .toLocaleLowerCase()
    // \p{M} keeps combining marks (e.g. Hindi vowel signs), otherwise
    // "बिटुमेन" would be split into single letters and dropped.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Extract meaningful search terms.
 */
export function specificWords(query: string): string[] {
  const normalized = normalizeText(query)

  const words = normalized.split(/\s+/)

  const unique = new Set<string>()

  for (const word of words) {
    if (
      word.length < 2 ||
      STOPWORDS.has(word)
    ) {
      continue
    }

    unique.add(word)
  }

  return [...unique]
}

/**
 * Build meaningful phrases from the query.
 *
 * Example:
 *
 * "give me test report of mak premix"
 *
 * gives phrases such as:
 *
 * "test report"
 * "report mak"
 * "mak premix"
 *
 * We do not hardcode any document type.
 */
export function queryPhrases(query: string): string[] {
  const words = specificWords(query)

  const phrases = new Set<string>()

  if (words.length > 0) {
    phrases.add(words.join(" "))
  }

  /*
   * Two-word phrases.
   */
  for (
    let i = 0;
    i < words.length - 1;
    i++
  ) {
    phrases.add(
      `${words[i]} ${words[i + 1]}`
    )
  }

  /*
   * Three-word phrases.
   */
  for (
    let i = 0;
    i < words.length - 2;
    i++
  ) {
    phrases.add(
      `${words[i]} ${words[i + 1]} ${words[i + 2]}`
    )
  }

  return [...phrases]
}


/**
 * Extract a relationship request from natural-language document queries.
 *
 * This is intentionally UNIVERSAL: the code does not know any particular
 * laboratory, company, product, or document category. It only understands
 * relationship language such as "tested by", "issued by", "inspected by",
 * etc., and extracts the entity supplied by the user.
 */
export interface RelationshipRequest {
  relation: string
  entity: string
}

export const RELATION_PATTERNS: Array<{
  relation: string
  pattern: RegExp
}> = [
  { relation: "tested-by", pattern: /\btested\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "testing-by", pattern: /\btesting\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "issued-by", pattern: /\bissued\s+(?:by|from)\s+(.+)$/i },
  { relation: "conducted-by", pattern: /\bconducted\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "inspected-by", pattern: /\binspected\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "approved-by", pattern: /\bapproved\s+(?:by|from)\s+(.+)$/i },
  { relation: "certified-by", pattern: /\bcertified\s+(?:by|from)\s+(.+)$/i },
  { relation: "performed-by", pattern: /\bperformed\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "verified-by", pattern: /\bverified\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "analyzed-by", pattern: /\banaly[sz]ed\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "examined-by", pattern: /\bexamined\s+(?:by|at|from)\s+(.+)$/i },
  { relation: "tested-at", pattern: /\btest(?:ed)?\s+(?:at|in)\s+(.+)$/i },
]

export function extractRelationshipRequest(query: string): RelationshipRequest | null {
  const normalized = normalizeText(query)

  for (const item of RELATION_PATTERNS) {
    const match = normalized.match(item.pattern)
    if (!match?.[1]) continue

    let entity = normalizeText(match[1])
      .replace(/^the\s+/, "")
      .replace(/\s+(?:please|thanks|thank you)$/i, "")
      .trim()

    if (entity.length < 2) continue

    return {
      relation: item.relation,
      entity,
    }
  }

  return null
}

export function relationshipAnchors(relation: string): string[] {
  switch (relation) {
    case "tested-by":
    case "testing-by":
    case "tested-at":
      return [
        "tested by",
        "tested at",
        "testing laboratory",
        "testing lab",
        "test laboratory",
        "test lab",
        "laboratory",
        "lab",
      ]
    case "issued-by":
      return ["issued by", "issuing authority", "issuing laboratory", "issued from"]
    case "conducted-by":
      return ["conducted by", "conducted at", "performed by"]
    case "inspected-by":
      return ["inspected by", "inspection by", "inspection agency", "inspecting agency"]
    case "approved-by":
      return ["approved by", "approval by", "approving authority"]
    case "certified-by":
      return ["certified by", "certification by", "certification body"]
    case "performed-by":
      return ["performed by", "performed at", "carried out by"]
    case "verified-by":
      return ["verified by", "verification by", "verified at"]
    case "analyzed-by":
      return ["analyzed by", "analysed by", "analysis by", "laboratory"]
    case "examined-by":
      return ["examined by", "examination by", "laboratory"]
    default:
      return []
  }
}

/**
 * Verify that the requested entity has a meaningful relationship with the
 * requested document, instead of merely appearing somewhere in the file.
 *
 * The check is deliberately based on proximity/context and document identity.
 * It does not contain any hardcoded company or laboratory names.
 */
export function hasRelationshipEvidence(
  candidate: DocumentCandidate,
  request: RelationshipRequest,
  query: string,
): boolean {
  const title = normalizeText(candidate.title)
  const fileName = normalizeText(candidate.fileName)
  const keyword = normalizeText(candidate.keyword)
  const summary = normalizeText(candidate.summary)
  const extractedText = normalizeText(candidate.extractedText)

  if (!extractedText && !title && !fileName && !summary) return false

  const entity = request.entity
  const anchors = relationshipAnchors(request.relation)
  const queryTerms = specificWords(query)
  const entityTerms = new Set(entity.split(/\s+/).filter(Boolean))
  const documentTypeTerms = queryTerms.filter(
    (term) => !entityTerms.has(term) && term.length >= 3,
  )

  const identityText = `${title} ${fileName} ${keyword} ${summary}`

  // If the entity is explicitly present in the document identity, that is
  // useful evidence, but the document still needs evidence of the requested
  // relationship or document type.
  const entityInIdentity = identityText.includes(entity)

  if (extractedText.includes(entity)) {
    const positions: number[] = []
    let from = 0

    while (true) {
      const index = extractedText.indexOf(entity, from)
      if (index < 0) break
      positions.push(index)
      from = index + Math.max(entity.length, 1)
      if (positions.length >= 20) break
    }

    for (const position of positions) {
      const windowStart = Math.max(0, position - 350)
      const windowEnd = Math.min(
        extractedText.length,
        position + entity.length + 350,
      )
      const window = extractedText.slice(windowStart, windowEnd)

      const hasAnchor = anchors.some((anchor) => window.includes(anchor))
      const hasDocumentType = documentTypeTerms.some(
        (term) => window.includes(term),
      )

      if (hasAnchor && (hasDocumentType || entityInIdentity)) {
        return true
      }
    }
  }

  // Some reports put the laboratory/entity in the title or filename and the
  // relationship wording in the extracted body. Accept that combination only
  // when the requested document-type terms are also supported.
  if (entityInIdentity) {
    const hasAnchor = anchors.some((anchor) => extractedText.includes(anchor))
    const hasDocumentType = documentTypeTerms.some(
      (term) => title.includes(term) || fileName.includes(term) || extractedText.includes(term),
    )

    if (hasAnchor && hasDocumentType) return true
  }

  return false
}

export function hasRequestedDocumentTypeEvidence(
  candidate: DocumentCandidate,
  query: string,
): boolean {
  const terms = specificWords(query)
  if (terms.length === 0) return false

  const text = [
    candidate.title,
    candidate.fileName,
    candidate.keyword,
    candidate.summary,
    candidate.extractedText,
  ]
    .map(normalizeText)
    .join(" ")

  // Require at least one meaningful query term in document identity/content.
  // This is intentionally generic and does not assume a fixed category.
  return terms.some((term) => text.includes(term))
}


/**
 * Universal query intent.
 *
 * This remains generic: no company, product, laboratory or
 * document name is hardcoded.
 */
export interface QueryIntent {
  documentTypeTerms: string[]
  subjectTerms: string[]
  relationshipRequest: RelationshipRequest | null
}

export const QUERY_DOCUMENT_TYPE_TERMS = new Set([
  "test", "tests", "tested", "testing",
  "report", "reports",
  "certificate", "certificates", "certification",
  "approval", "approvals",
  "inspection", "inspections",
  "warranty", "warranties",
  "manual", "manuals",
  "datasheet", "datasheets",
  // Common abbreviations: technical / (material) safety data sheet,
  // certificate of analysis.
  "tds", "msds", "sds", "coa",
  "brochure", "brochures",
  "catalogue", "catalogues", "catalog", "catalogs",
  "specification", "specifications",
  "invoice", "invoices",
  "quotation", "quotations",
  "purchase", "purchases",
  "order", "orders",
  "contract", "contracts",
  "agreement", "agreements",
  "letter", "letters",
  "form", "forms",
  "statement", "statements",
  "record", "records",
  "policy", "policies",
])

export function extractQueryIntent(query: string): QueryIntent {
  const normalized = normalizeText(query)
  const relationshipRequest =
    extractRelationshipRequest(normalized)

  let baseQuery = normalized

  if (relationshipRequest) {
    baseQuery = baseQuery.replace(
      /\b(tested|testing|issued|conducted|inspected|approved|certified|performed|verified|analyzed|analysed|examined)\s+(?:by|at|from|in)\s+.+$/i,
      " "
    )
  }

  const words = specificWords(baseQuery)

  const documentTypeTerms = [
    ...new Set(
      words.filter((word) =>
        QUERY_DOCUMENT_TYPE_TERMS.has(word)
      )
    ),
  ]

  const subjectTerms = [
    ...new Set(
      words.filter(
        (word) =>
          !QUERY_DOCUMENT_TYPE_TERMS.has(word)
      )
    ),
  ]

  if (relationshipRequest) {
    for (const term of specificWords(
      relationshipRequest.entity
    )) {
      if (
        !subjectTerms.includes(term) &&
        !QUERY_DOCUMENT_TYPE_TERMS.has(term)
      ) {
        subjectTerms.push(term)
      }
    }
  }

  return {
    documentTypeTerms,
    subjectTerms,
    relationshipRequest,
  }
}

export function satisfiesQueryIntent(
  candidate: DocumentCandidate,
  intent: QueryIntent,
  originalQuery: string
): boolean {
  const title = normalizeText(candidate.title)
  const fileName = normalizeText(candidate.fileName)
  const keyword = normalizeText(candidate.keyword)
  const summary = normalizeText(candidate.summary)
  const extractedText = normalizeText(candidate.extractedText)

  const identityText =
    `${title} ${fileName} ${keyword} ${summary}`
  const allText =
    `${identityText} ${extractedText}`

  if (intent.subjectTerms.length > 0) {
    const subjectPhrase = intent.subjectTerms.join(" ")

    /*
     * For an explicit subject request such as:
     * "test report of MAK PREMIX"
     * "certificate of XYZ"
     *
     * prefer an exact subject match in the document identity.
     *
     * Whole words only: "mak premix" matches "mak premix superior tds"
     * but not "mak premixes".
     */
    // Both sides are normalized (single spaces, no punctuation), so a
    // space-padded substring check is a whole-word phrase match.
    const subjectInIdentity =
      containsPhrase(identityText, subjectPhrase)

    if (subjectInIdentity) {
      // Exact subject identity is the strongest signal.
    } else {
      /*
       * If the exact subject is not in the title/filename/keyword,
       * allow it in extracted content only when all subject terms
       * are present. This supports reports whose title is generic
       * but whose body identifies the tested product.
       */
      // Whole words only: "premix" must not match "premixes".
      const allWords = new Set(allText.split(" "))
      const subjectTermHits =
        intent.subjectTerms.filter((term) =>
          allWords.has(term)
        ).length

      if (
        subjectTermHits <
        intent.subjectTerms.length
      ) {
        return false
      }
    }
  }

  if (intent.documentTypeTerms.length > 0) {
    const typeHits = intent.documentTypeTerms.filter((term) =>
      allText.includes(term)
    )

    if (
      typeHits.length <
      intent.documentTypeTerms.length
    ) {
      return false
    }

    if (intent.documentTypeTerms.length >= 2) {
      const typePhrase =
        intent.documentTypeTerms.join(" ")

      if (
        !identityText.includes(typePhrase) &&
        !extractedText.includes(typePhrase)
      ) {
        let closeEnough = false

        for (const term of intent.documentTypeTerms) {
          const index = allText.indexOf(term)
          if (index < 0) continue

          const window = allText.slice(
            Math.max(0, index - 100),
            Math.min(allText.length, index + 220)
          )

          if (
            intent.documentTypeTerms.every(
              (required) => window.includes(required)
            )
          ) {
            closeEnough = true
            break
          }
        }

        if (!closeEnough) return false
      }
    }
  }

  if (intent.relationshipRequest) {
    if (
      !hasRelationshipEvidence(
        candidate,
        intent.relationshipRequest,
        originalQuery
      )
    ) {
      return false
    }
  }

  return true
}

/** Whole-word phrase match on normalized text. */
function containsPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false
  return ` ${text} `.includes(` ${phrase} `)
}

/** Title, file name and keyword of a document, normalized. */
function nameText(candidate: DocumentCandidate): string {
  return [candidate.title, candidate.fileName, candidate.keyword]
    .map(normalizeText)
    .join(" ")
}

/** The requested subject ("mak premix") appears in the document's name. */
export function subjectInTitle(
  candidate: DocumentCandidate,
  intent: QueryIntent
): boolean {
  return containsPhrase(nameText(candidate), intent.subjectTerms.join(" "))
}

/** Every requested document type ("tds") appears in the document's name. */
export function documentTypeInTitle(
  candidate: DocumentCandidate,
  intent: QueryIntent
): boolean {
  if (intent.documentTypeTerms.length === 0) return false
  const words = new Set(nameText(candidate).split(" "))
  return intent.documentTypeTerms.every((term) => words.has(term))
}

/**
 * For a request like "TDS of MAK PREMIX": when at least one document has
 * the subject in its name, drop documents that are named as the requested
 * type but for a different subject ("MAK EMULSION TDS" that merely
 * mentions premix in its body). Documents with a generic name (e.g. a lab
 * report titled only by number) are kept. No change when the query has no
 * subject or no document type.
 */
export function preferTitledSubjectMatches<T extends DocumentCandidate>(
  documents: T[],
  intent: QueryIntent
): T[] {
  if (
    intent.subjectTerms.length === 0 ||
    intent.documentTypeTerms.length === 0
  ) {
    return documents
  }

  if (!documents.some((document) => subjectInTitle(document, intent))) {
    return documents
  }

  return documents.filter(
    (document) =>
      subjectInTitle(document, intent) ||
      !documentTypeInTitle(document, intent)
  )
}

/* ------------------------------------------------------------------ */
/* Multi-item requests: "give me tds of\n1. product a\n2. product b"   */
/* ------------------------------------------------------------------ */

export interface ListRequest {
  /** Document-type words from the request line, e.g. ["tds"]. */
  typeTerms: string[]
  /** One entry per requested item, as the user wrote it. */
  items: string[]
}

/** Numbered or bulleted line: "1. x", "2) x", "3- x", "- x", "• x". */
const LIST_ITEM_LINE = /^\s*(?:\d{1,3}\s*[.):-]|[-*•])\s*(.+?)\s*$/

/** "tdsof" / "coafor" typed without a space → "tds of" / "coa for". */
export function splitGluedConnectors(text: string): string {
  return text.replace(/\b([\p{L}]+?)(of|for)\b/giu, (whole, word: string, connector: string) =>
    QUERY_DOCUMENT_TYPE_TERMS.has(word.toLowerCase()) ? `${word} ${connector}` : whole
  )
}

function typeTermsOf(text: string): string[] {
  return [
    ...new Set(
      specificWords(splitGluedConnectors(text)).filter((word) =>
        QUERY_DOCUMENT_TYPE_TERMS.has(word)
      )
    ),
  ]
}

/** An item needs at least one word that isn't a request/type word. */
function hasSubject(item: string): boolean {
  return specificWords(item).some((word) => !QUERY_DOCUMENT_TYPE_TERMS.has(word))
}

/**
 * Recognise a request for several documents at once, either as numbered /
 * bulleted lines or as a comma-separated list ("tds of a, b and c").
 * Returns null for ordinary single-subject requests.
 */
export function parseListRequest(text: string, maxItems = 30): ListRequest | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const header: string[] = []
  let items: string[] = []

  for (const line of lines) {
    const match = LIST_ITEM_LINE.exec(line)
    if (match) items.push(match[1])
    else if (items.length === 0) header.push(line)
    // An unnumbered line inside the list is still an item.
    else items.push(line)
  }

  let headerText = header.join(" ")

  if (items.length < 2) {
    // Comma / semicolon list on one line: "tds of a, b, c and d".
    const flat = splitGluedConnectors(lines.join(" "))
    const parts = flat.split(/\s*[,;]\s*/).filter(Boolean)
    if (parts.length < 2) return null

    // The last part may hold "x and y".
    const last = parts.pop() as string
    parts.push(...last.split(/\s+and\s+/i))

    // The first part carries the request: "give me tds of a" → "a".
    // Only "… of/for a, b, c" counts as a list; a comma elsewhere in an
    // ordinary request ("tds of x, latest version") does not.
    const first = parts[0]
    const connector = /^(.*\b(?:of|for))\s+(.+)$/i.exec(first)
    if (!connector) return null
    headerText = connector[1]
    parts[0] = connector[2]
    // Two comma parts are too ambiguous ("x, latest version"); a one-line
    // list needs at least three items. Numbered lists have no such limit.
    if (parts.length < 3) return null
    items = parts
  }

  items = items
    .map((item) => item.replace(/\s+/g, " ").trim())
    .filter(hasSubject)

  if (items.length < 2) return null

  return {
    typeTerms: typeTermsOf(headerText),
    items: items.slice(0, maxItems),
  }
}
