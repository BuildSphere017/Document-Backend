
import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { Readable } from "node:stream"
import { env } from "../config/env.js"
import { ApiError } from "../utils/ApiError.js"

let client: SupabaseClient | null = null

function getClient(): SupabaseClient {
  if (!env.supabase.enabled) {
    throw ApiError.internal(
      "Supabase Storage is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY."
    )
  }

  if (!client) {
    client = createClient(
      env.supabase.url,
      env.supabase.serviceRoleKey,
      {
        auth: {
          persistSession: false,
        },
      }
    )
  }

  return client
}

export const storage = {
  enabled: env.supabase.enabled,

  /** Upload a buffer to the configured bucket. Returns the object path. */
  async upload(
    path: string,
    buffer: Buffer,
    contentType: string
  ): Promise<string> {
    const supabase = getClient()

    const { error } = await supabase.storage
      .from(env.supabase.bucket)
      .upload(path, buffer, {
        contentType,
        upsert: false,
      })

    if (error) {
      throw ApiError.internal(
        `Storage upload failed: ${error.message}`
      )
    }

    return path
  },

  /**
   * Create a time-limited signed URL.
   *
   * download = undefined
   * → Browser can preview PDF/images.
   *
   * download = filename
   * → Browser is instructed to download the file.
   */
  async signedUrl(
    path: string,
    expiresInSeconds = 60 * 60,
    download?: string | boolean
  ): Promise<string> {
    const supabase = getClient()

    const { data, error } = await supabase.storage
      .from(env.supabase.bucket)
      .createSignedUrl(
        path,
        expiresInSeconds,
        download !== undefined
          ? { download }
          : undefined
      )

    if (error || !data) {
      throw ApiError.internal(
        `Could not create signed URL: ${
          error?.message ?? "Unknown error"
        }`
      )
    }

    return data.signedUrl
  },

  /** Download an object as a Buffer (used by the AI processing pipeline). */
  async download(path: string): Promise<Buffer> {
    const supabase = getClient()

    const { data, error } = await supabase.storage
      .from(env.supabase.bucket)
      .download(path)

    if (error || !data) {
      throw ApiError.internal(
        `Storage download failed: ${
          error?.message ?? "Unknown error"
        }`
      )
    }

    return Buffer.from(await data.arrayBuffer())
  },

  /**
   * Download an object as a stream for memory-efficient ZIP exports.
   * This avoids buffering the entire file in application memory.
   *
   * The short-lived signed URL is created and fetched here on the server;
   * it is never sent to the browser. `responseTimeoutMs` bounds the wait
   * for the storage response to start, not the transfer itself.
   */
  async downloadStream(
    path: string,
    responseTimeoutMs = 30_000,
  ): Promise<Readable> {
    const url = await this.signedUrl(path, 60 * 5)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), responseTimeoutMs)

    let response: Response
    try {
      response = await fetch(url, { signal: controller.signal })
    } catch (err) {
      throw ApiError.internal(
        controller.signal.aborted
          ? "Storage did not respond in time"
          : `Storage streaming download failed: ${(err as Error)?.message ?? err}`
      )
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok || !response.body) {
      // Release the connection before giving up on this object.
      await response.body?.cancel().catch(() => {})
      throw ApiError.internal(
        `Storage streaming download failed: HTTP ${response.status}`
      )
    }

    return Readable.fromWeb(response.body as any)
  },

  /**
   * Read a whole object into memory, with a time limit on the entire
   * transfer. Used for ZIP entries small enough to hold in memory, so a
   * failed read can be retried or skipped before anything is written.
   */
  async downloadBuffer(
    path: string,
    timeoutMs = 60_000,
  ): Promise<Buffer> {
    const url = await this.signedUrl(path, 60 * 5)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const response = await fetch(url, { signal: controller.signal })

      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw ApiError.internal(
          `Storage download failed: HTTP ${response.status}`
        )
      }

      return Buffer.from(await response.arrayBuffer())
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw ApiError.internal(
        controller.signal.aborted
          ? "Storage did not respond in time"
          : `Storage download failed: ${(err as Error)?.message ?? err}`
      )
    } finally {
      clearTimeout(timer)
    }
  },

  /** Remove objects from Supabase Storage. */
  async remove(paths: string[]): Promise<void> {
    const supabase = getClient()

    const { error } = await supabase.storage
      .from(env.supabase.bucket)
      .remove(paths)

    if (error) {
      throw ApiError.internal(
        `Storage delete failed: ${error.message}`
      )
    }
  },
}
