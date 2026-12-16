/** Error thrown by withTimeout when the time limit is reached. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TimeoutError"
  }
}

/**
 * Resolve/reject like `promise`, or reject with a TimeoutError after `ms`.
 * `onTimeout` runs once when the limit is hit (e.g. to kill a worker); the
 * original promise keeps running but its result is ignored.
 * `ms <= 0` or non-finite means "no limit".
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onTimeout?: () => void
): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.()
      } catch {
        /* best effort */
      }
      reject(new TimeoutError(message))
    }, ms)

    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/** Positive integer from an env variable, or the fallback. */
export function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
