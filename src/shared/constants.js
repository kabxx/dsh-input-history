/** Shared constants and validation helpers for @kabxx/dsh-input-history. */

export const PACKAGE_NAME = '@kabxx/dsh-input-history'
export const LOCALE_NAMESPACE = 'inputHistory'
export const HOST_ENDPOINT = '/api/dsh-input-history'
export const CLIENT_ENDPOINT = 'api/dsh-input-history'

export const HISTORY_SCOPES = Object.freeze(['global', 'workspace', 'session'])
export const DEFAULT_SCOPE = 'global'
export const DEFAULT_MAX_ENTRIES = 100
export const MIN_MAX_ENTRIES = 10
export const MAX_MAX_ENTRIES = 2000
export const MAX_PROMPT_LENGTH = 50_000
export const RAPID_DEDUPE_WINDOW_MS = 5_000
export const MAX_BACKFILL_SESSIONS = 30
export const HISTORY_SCHEMA_VERSION = 1

export const DEFAULT_CONFIG = Object.freeze({
  scope: DEFAULT_SCOPE,
  maxEntries: DEFAULT_MAX_ENTRIES,
})

/**
 * Normalize a raw prompt string while matching DSH's own submission
 * serialization (`serializeDraftPrompt`): unify CRLF/CR line endings to LF and
 * trim outer leading/trailing whitespace, preserving internal indentation and
 * Markdown hard line breaks (trailing two spaces before `\n`).
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizePrompt(value) {
  if (typeof value !== 'string') return null
  const trimmed = value
    .replace(/\r\n?/g, '\n')
    .trim()
  if (trimmed.length === 0 || trimmed.length > MAX_PROMPT_LENGTH) return null
  return trimmed
}

/**
 * Clamp and validate maxEntries.
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function normalizeMaxEntries(value, fallback = DEFAULT_MAX_ENTRIES) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < MIN_MAX_ENTRIES) return MIN_MAX_ENTRIES
  if (rounded > MAX_MAX_ENTRIES) return MAX_MAX_ENTRIES
  return rounded
}

/**
 * Validate a history scope value.
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {'global' | 'workspace' | 'session'}
 */
export function normalizeScope(value, fallback = DEFAULT_SCOPE) {
  return HISTORY_SCOPES.includes(value) ? value : fallback
}

/**
 * Normalize a workspace directory path syntactically into a single canonical
 * key across POSIX and Windows path spellings:
 * - Unwraps Windows extended-length prefixes (`\\?\C:\...`, `\\?\UNC\...`).
 * - Unifies separators, collapses `.` / `..`, strips redundant trailing slashes
 *   (preserving filesystem roots `/`, `c:\`, and UNC `\\server\share`).
 * - Lowercases Windows drive and UNC paths so equivalent Windows spellings
 *   (`C:/Work/App/` vs `c:\work\app`) match one workspace.
 * - Preserves case on POSIX paths (`/home/User/App/` -> `/home/User/App`).
 *
 * @param {unknown} value
 * @param {string} [platform]
 * @returns {string}
 */
export function normalizeWorkspacePath(value, platform) {
  if (typeof value !== 'string') return ''
  let raw = value.trim()
  if (raw.length === 0) return ''

  const effectivePlatform = platform
    ?? (typeof process !== 'undefined' && process && typeof process.platform === 'string'
      ? process.platform
      : 'posix')

  // Unwrap Windows extended-length prefixes (`\\?\UNC\server\share...` and `\\?\C:\...`).
  if (/^\\\\\?\\UNC[\\/]/i.test(raw)) {
    raw = `\\\\${raw.slice(8)}`
  } else if (/^\\\\\?\\[A-Za-z]:(?:[\\/]|$)/.test(raw)) {
    raw = raw.slice(4)
  }

  // Windows drive-letter path (`C:\...`, `c:/...`, or `C:`).
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(raw)) {
    const drive = raw[0].toLowerCase()
    const rest = raw.slice(2).replace(/\\/g, '/')
    const segments = []
    for (const part of rest.split('/')) {
      if (!part || part === '.') continue
      if (part === '..') {
        if (segments.length > 0) segments.pop()
      } else {
        segments.push(part.toLowerCase())
      }
    }
    return segments.length === 0 ? `${drive}:\\` : `${drive}:\\${segments.join('\\')}`
  }

  // Windows UNC path (`\\server\share\...`, `//server/share\...`, or `//server/share/...` on win32).
  const isUnc = raw.startsWith('\\\\')
    || (raw.startsWith('//') && (effectivePlatform === 'win32' || raw.includes('\\')))
  if (isUnc) {
    const unified = raw.replace(/\\/g, '/').replace(/^\/+/, '')
    const parts = unified.split('/').filter(Boolean)
    if (parts.length >= 2) {
      const server = parts[0].toLowerCase()
      const share = parts[1].toLowerCase()
      const segments = []
      for (let i = 2; i < parts.length; i += 1) {
        const part = parts[i]
        if (part === '.') continue
        if (part === '..') {
          if (segments.length > 0) segments.pop()
        } else {
          segments.push(part.toLowerCase())
        }
      }
      return segments.length === 0
        ? `\\\\${server}\\${share}`
        : `\\\\${server}\\${share}\\${segments.join('\\')}`
    }
  }

  // POSIX absolute path (`/a/b/../c/` -> `/a/c`, `/` -> `/`).
  if (raw.startsWith('/')) {
    const segments = []
    for (const part of raw.split('/')) {
      if (!part || part === '.') continue
      if (part === '..') {
        if (segments.length > 0) segments.pop()
      } else {
        segments.push(part)
      }
    }
    return segments.length === 0 ? '/' : `/${segments.join('/')}`
  }

  // Relative or non-standard path: normalize separators and trailing slash.
  const hasOnlyBackslash = raw.includes('\\') && !raw.includes('/')
  const unified = raw.replace(/\\/g, '/')
  const segments = []
  for (const part of unified.split('/')) {
    if (!part || part === '.') continue
    if (part === '..' && segments.length > 0 && segments[segments.length - 1] !== '..') {
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  if (segments.length === 0) return '.'
  return hasOnlyBackslash ? segments.join('\\') : segments.join('/')
}
