import "dotenv/config"
import { validateJwtSecret } from "./jwtSecret.js"

const isProduction = process.env.NODE_ENV === "production"

/**
 * JWT secret must be present and strong. In production the server refuses
 * to start with a weak/placeholder secret; in development it only warns.
 */
function loadJwtSecret(): string {
  const { value, problem, fatal } = validateJwtSecret(
    process.env.JWT_SECRET,
    isProduction,
  )

  if (problem) {
    if (fatal) {
      throw new Error(`${problem}. Generate one with: openssl rand -hex 32`)
    }

    console.warn(`[env] WARNING: ${problem} (allowed in development only)`)
  }

  return value
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",

  isProd: isProduction,

  port:
    Number(process.env.PORT ?? 4000),

  corsOrigin:
    (process.env.CORS_ORIGIN ??
      "http://localhost:5173")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),

  jwtSecret: loadJwtSecret(),

  jwtExpiresIn:
    process.env.JWT_EXPIRES_IN ?? "1d",

  /** Optional cookie domain for the auth cookie (normally leave unset). */
  cookieDomain:
    (process.env.COOKIE_DOMAIN ?? "").trim() || undefined,

  /** Also return the JWT in the login body (for scripts / non-browser clients). */
  authReturnToken:
    process.env.AUTH_RETURN_TOKEN === "true",

  storageLimitGb:
    Number(
      process.env.STORAGE_LIMIT_GB ?? 1
    ),

  maxFileSizeMb:
    Number(
      process.env.MAX_FILE_SIZE_MB ?? 25
    ),

  /** Max pages rendered + OCR'd per scanned PDF. */
  ocrMaxPages:
    Number(
      process.env.OCR_MAX_PAGES ?? 30
    ),

  /** Max files per bulk upload request. */
  bulkUploadMaxFiles:
    Number(
      process.env.BULK_UPLOAD_MAX_FILES ?? 10
    ),

  /** Max documents in one "Download as ZIP" request. */
  zipMaxFiles:
    Number(
      process.env.ZIP_MAX_FILES ?? 500
    ),

  /** Max combined size (MB, before compression) of one ZIP download. */
  zipMaxTotalMb:
    Number(
      process.env.ZIP_MAX_TOTAL_MB ?? 1024
    ),

  /**
   * Files up to this size (MB) are read completely, with one retry, before
   * being added to a ZIP, so a storage hiccup skips just that file.
   * Larger files are streamed (a failure mid-file aborts the download).
   */
  zipBufferMaxMb:
    Number(
      process.env.ZIP_BUFFER_MAX_MB ?? 50
    ),

  /**
   * Public origin of this API (e.g. https://makphalt-dms.onrender.com).
   * ZIP download links point here directly so large downloads don't pass
   * through the web host's proxy. Render sets RENDER_EXTERNAL_URL itself.
   * Empty → links are relative to the web app's API base URL.
   */
  publicApiUrl:
    (
      process.env.PUBLIC_API_URL ??
      process.env.RENDER_EXTERNAL_URL ??
      ""
    )
      .trim()
      .replace(/\/+$/, ""),

  supabase: {
    url:
      process.env.SUPABASE_URL ?? "",

    serviceRoleKey:
      process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",

    bucket:
      (
        process.env.SUPABASE_BUCKET ??
        "Documents"
      ).trim(),

    enabled:
      Boolean(
        process.env.SUPABASE_URL &&
        process.env.SUPABASE_SERVICE_ROLE_KEY
      ),
  },

  ai: {
    provider:
      (process.env.AI_PROVIDER ??
        "ollama") as
        | "ollama"
        | "gemini"
        | "openai",

    ollamaBaseUrl:
      process.env.OLLAMA_BASE_URL ??
      "http://localhost:11434",

    ollamaChatModel:
      process.env.OLLAMA_CHAT_MODEL ??
      "llama3.1",

    ollamaEmbedModel:
      process.env.OLLAMA_EMBED_MODEL ??
      "nomic-embed-text",

    geminiApiKey:
      process.env.GEMINI_API_KEY ?? "",

    /**
     * Optional relay for Gemini calls (e.g. https://<app>.vercel.app/api/gemini).
     * Needed when the server's region is blocked by Gemini
     * ("User location is not supported"). Requires GEMINI_RELAY_SECRET.
     */
    geminiRelayUrl:
      (process.env.GEMINI_RELAY_URL ?? "").trim(),

    geminiRelaySecret:
      (process.env.GEMINI_RELAY_SECRET ?? "").trim(),

    geminiChatModel:
      process.env.GEMINI_CHAT_MODEL ??
      "gemini-3.5-flash",

    openaiApiKey:
      process.env.OPENAI_API_KEY ?? "",
  },
}