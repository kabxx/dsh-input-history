import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const requireHere = createRequire(import.meta.url)

function buildResolvers() {
  const list = []
  if (process.env.DSH_INSTALL_DIR) {
    try {
      list.push(createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json')))
    } catch {
      // Ignore if DSH_INSTALL_DIR is not readable.
    }
  }
  if (process.argv[1]) {
    try {
      list.push(createRequire(realpathSync(process.argv[1])))
    } catch {
      // Inline or embedded launchers may not expose a real filesystem argv[1].
    }
  }
  list.push(requireHere)
  return list
}

const resolvers = buildResolvers()

function pickEsmEntry(pkg) {
  const rootExport = pkg?.exports?.['.']
  if (typeof rootExport === 'string') return rootExport
  if (rootExport && typeof rootExport === 'object') {
    const candidate = rootExport.import ?? rootExport.default ?? rootExport.require
    if (typeof candidate === 'string') return candidate
    if (candidate && typeof candidate === 'object') {
      const nested = candidate.default ?? candidate.import ?? candidate.require
      if (typeof nested === 'string') return nested
    }
  }
  return pkg?.module ?? pkg?.main ?? null
}

function resolveEsmEntry(specifier) {
  for (const req of resolvers) {
    try {
      const pkgPath = req.resolve(`${specifier}/package.json`)
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const entry = pickEsmEntry(pkg)
      if (typeof entry === 'string') {
        return resolve(dirname(pkgPath), entry)
      }
    } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
        throw error
      }
    }
    try {
      return req.resolve(specifier)
    } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
  return null
}

/**
 * Dynamically import a package provided by the running DSH installation via its
 * ESM entrypoint so shared singletons (e.g. Schemastery) match the Host runtime
 * without hitting Node 26 CJS-of-ESM race conditions.
 */
export async function importDshModule(specifiers) {
  const candidates = Array.isArray(specifiers) ? specifiers : [specifiers]
  for (const name of candidates) {
    const entryPath = resolveEsmEntry(name)
    if (entryPath) {
      return import(pathToFileURL(entryPath).href)
    }
  }
  throw new Error(`@kabxx/dsh-input-history could not resolve Host module: ${candidates.join(', ')}`)
}
