/**
 * Pure JWT-secret validation (no env access, no side effects) so it can be
 * unit tested. `env.ts` applies the result at startup.
 */

export const PLACEHOLDER_SECRETS = new Set([
  "dev-insecure-secret-change-me",
  "REPLACE-WITH-64-RANDOM-HEX-CHARS",
  "change-me",
  "changeme",
  "secret",
])

export const MIN_JWT_SECRET_LENGTH = 32

export interface JwtSecretCheck {
  /** Trimmed secret value. */
  value: string
  /** Human-readable problem, or null when the secret is acceptable. */
  problem: string | null
  /** True when startup must be refused (production, or no secret at all). */
  fatal: boolean
}

export function validateJwtSecret(
  raw: string | undefined,
  isProduction: boolean,
): JwtSecretCheck {
  const value = (raw ?? "").trim()

  const problem = !value
    ? "JWT_SECRET is not set"
    : value.length < MIN_JWT_SECRET_LENGTH
      ? `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters`
      : PLACEHOLDER_SECRETS.has(value) || value.startsWith("paste-a-")
        ? "JWT_SECRET is still a placeholder value"
        : null

  return {
    value,
    problem,
    fatal: Boolean(problem) && (isProduction || !value),
  }
}
