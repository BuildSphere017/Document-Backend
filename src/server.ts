import { createApp } from "./app.js"
import { env } from "./config/env.js"
import { prisma } from "./config/prisma.js"
import { drainPipeline, recoverStuckDocuments } from "./ai/pipeline.js"
import { checkEmbeddingConfig } from "./ai/ai.provider.js"

/*
 * Last-resort safety nets. A stray rejection from background work is
 * logged and the process keeps running. An uncaught exception leaves the
 * process in an unknown state, so it is logged and the process exits
 * (the platform restarts it); the short delay lets the log flush.
 */
process.on("unhandledRejection", (reason) => {
  console.error(
    "[process] unhandled rejection:",
    (reason as Error)?.message ?? String(reason)
  )
})

process.on("uncaughtException", (err) => {
  console.error("[process] uncaught exception:", err?.stack ?? err?.message ?? err)
  setTimeout(() => process.exit(1), 100)
})

/** Upper bound on a graceful shutdown before the process is forced down. */
const SHUTDOWN_TIMEOUT_MS = 25_000
/** How long running AI jobs may take to finish during shutdown. */
const PIPELINE_DRAIN_MS = 20_000

async function bootstrap() {
  const app = createApp()

  // Verify DB connectivity before accepting traffic
  try {
    await prisma.$connect()
    console.log("✓ Database connected")
  } catch (err) {
    console.error("✗ Database connection failed:", (err as Error)?.message ?? err)
    process.exit(1)
  }

  const server = app.listen(env.port, () => {
    console.log(`\n🚀 MAKPHALT DMS API running`)
    console.log(`   → http://localhost:${env.port}/api`)
    console.log(`   → env: ${env.nodeEnv}  |  AI provider: ${env.ai.provider}`)
    console.log(`   → storage: ${env.supabase.enabled ? "Supabase" : "NOT CONFIGURED"}\n`)

    checkEmbeddingConfig()

    // Re-queue documents left in PROCESSING by a crash or deploy. Only
    // documents stale for ~15 min are taken (so a still-running instance
    // keeps its jobs); the pipeline re-checks every 5 minutes after this.
    void recoverStuckDocuments()
  })

  let shuttingDown = false

  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n${signal} received — shutting down gracefully…`)

    // Long-lived responses (SSE AI answers, ZIP streams) can keep
    // server.close() waiting forever; force the exit after a deadline.
    setTimeout(() => {
      console.error("[process] graceful shutdown timed out — forcing exit")
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS).unref()

    // Stop accepting connections; resolves once in-flight requests end.
    const httpClosed = new Promise<void>((resolve) =>
      server.close(() => resolve()),
    )

    // Drop keep-alive sockets that are not serving a request (Node 18.2+).
    server.closeIdleConnections?.()

    // Stop taking AI jobs and let running ones finish; anything left stays
    // PROCESSING and is re-queued by recovery once it is stale (~15 min).
    await drainPipeline(PIPELINE_DRAIN_MS)

    await httpClosed
    await prisma.$disconnect().catch(() => {})
    process.exit(0)
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"))
  process.on("SIGINT", () => shutdown("SIGINT"))
}

bootstrap().catch((err) => {
  console.error("Fatal bootstrap error:", err)
  process.exit(1)
})
