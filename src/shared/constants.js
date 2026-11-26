/** Shared constants and validation helpers for @kabxx/dsh-input-history. */

export const PACKAGE_NAME = '@kabxx/dsh-input-history'

/** Host-only session projection key registered on `ctx.sessionProjections`. */
export const PROJECTION_KEY = 'kabxxInputHistory'

/** Persisted projection checkpoint version (bump if state shape or fold changes). */
export const PROJECTION_STATE_VERSION = 5

/** Authenticated Host read route returning ONLY the requested session's history. */
export const API_PATH = '/api/dsh-input-history'

/** Document-relative client route matching DSH's subpath-safe routing convention. */
export const API_ROUTE = 'api/dsh-input-history'

/** Maximum prompts retained and navigable per session. */
export const MAX_ENTRIES = 100

/** Maximum normalized prompt length retained in session history. */
export const MAX_PROMPT_LENGTH = 50_000

/**
 * Normalize a user prompt string for history storage and comparison.
 * Unifies line endings and trims leading/trailing whitespace while preserving
 * internal line structure (including Markdown hard line breaks such as trailing
 * double spaces before `\n`).
 * Returns `null` when empty or exceeding `MAX_PROMPT_LENGTH`.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizePrompt(raw) {
  if (typeof raw !== 'string') return null
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .trim()
  if (normalized.length === 0 || normalized.length > MAX_PROMPT_LENGTH) return null
  return normalized
}
