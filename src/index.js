/**
 * Host half of `@kabxx/dsh-chat-render-opt`.
 *
 * Exposes a validated `.volatile()` `Config` schema in `cordis.patch.yml` (allowing
 * `dsh-settings` to apply in-place config edits without restarting the plugin fiber
 * and emit `settings/document-updated` notifications), injects the live normalized
 * configuration into initial Web HTML via `webserver/index-inject`, and serves a
 * tiny no-store JSON endpoint for HMR activation, shell transports, and live sync.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BOOT_GLOBAL_NAME,
  CONFIG_API_ROUTE,
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS_NS,
  isPlainObject,
  normalizeConfig,
} from './config.js'

export const CONFIG_API_PATH = `/${CONFIG_API_ROUTE}`

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' })

const RESOLVE_FALLBACK_CODES = new Set([
  'MODULE_NOT_FOUND',
  'ERR_MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ENOENT',
])

const ACTIVE_EXPORT_CONDITIONS = new Set(['import', 'node', 'default'])

/**
 * Resolve a Node.js `exports` target following declared condition key order.
 * - Non-empty string: matched relative path
 * - `null`: explicitly blocked (must NOT fall through to later keys / `main`)
 * - `undefined`: no active ESM condition matched in this branch
 */
function resolveExportTarget(target) {
  if (target === null) return null
  if (typeof target === 'string') {
    return target.length > 0 ? target : undefined
  }
  if (Array.isArray(target)) {
    let sawNull = false
    for (const item of target) {
      const resolved = resolveExportTarget(item)
      if (typeof resolved === 'string') return resolved
      if (resolved === null) sawNull = true
    }
    return sawNull ? null : undefined
  }
  if (target && typeof target === 'object') {
    for (const key of Object.keys(target)) {
      if (!ACTIVE_EXPORT_CONDITIONS.has(key)) continue
      const resolved = resolveExportTarget(target[key])
      if (resolved !== undefined) return resolved
    }
  }
  return undefined
}

export function resolveEsmEntryFromPackageJson(pkgJsonPath) {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  } catch {
    return undefined
  }
  if (!manifest || typeof manifest !== 'object') return undefined

  const pkgDir = dirname(pkgJsonPath)
  if (Object.prototype.hasOwnProperty.call(manifest, 'exports') && manifest.exports !== undefined) {
    const exportsField = manifest.exports
    let rootTarget
    if (exportsField === null) {
      rootTarget = null
    } else if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
      rootTarget = exportsField
    } else if (typeof exportsField === 'object') {
      const keys = Object.keys(exportsField)
      const isSubpathMap = keys.some(key => key.startsWith('.'))
      rootTarget = isSubpathMap
        ? (Object.prototype.hasOwnProperty.call(exportsField, '.') ? exportsField['.'] : null)
        : exportsField
    }
    const resolved = resolveExportTarget(rootTarget)
    if (typeof resolved === 'string') {
      const abs = resolve(pkgDir, resolved)
      if (existsSync(abs)) return abs
    }
    return undefined
  }

  for (const field of ['module', 'main']) {
    const rel = manifest[field]
    if (typeof rel !== 'string' || rel.length === 0) continue
    const abs = resolve(pkgDir, rel)
    if (existsSync(abs)) return abs
  }
  return undefined
}

/**
 * Load `@deepseek-ai/schemastery` using DSH Host's runtime ESM resolution first
 * (intercepted via `peerDependencies` so CLI, Desktop, and embedded hosts share
 * one ESM instance without CJS/ESM dual-loading), falling back to an ESM entry
 * resolved from `DSH_INSTALL_DIR` or `process.argv[1]` for standalone scripts.
 */
export async function loadSchemastery() {
  try {
    const mod = await import('@deepseek-ai/schemastery')
    return mod.default ?? mod
  } catch (error) {
    if (!RESOLVE_FALLBACK_CODES.has(error?.code)) throw error
  }

  const resolvers = []
  if (process.env.DSH_INSTALL_DIR) {
    try {
      resolvers.push(createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json')))
    } catch {
      // Ignore unusable DSH_INSTALL_DIR anchor.
    }
  }
  if (process.argv[1]) {
    try {
      resolvers.push(createRequire(realpathSync(process.argv[1])))
    } catch {
      // Ignore synthetic argv[1].
    }
  }
  resolvers.push(createRequire(import.meta.url))

  for (const locate of resolvers) {
    let target
    try {
      const pkgJsonPath = locate.resolve('@deepseek-ai/schemastery/package.json')
      target = resolveEsmEntryFromPackageJson(pkgJsonPath)
    } catch (error) {
      if (!RESOLVE_FALLBACK_CODES.has(error?.code)) throw error
    }

    if (!target) {
      try {
        target = locate.resolve('@deepseek-ai/schemastery')
      } catch (error) {
        if (!RESOLVE_FALLBACK_CODES.has(error?.code)) throw error
        continue
      }
    }

    try {
      const mod = await import(pathToFileURL(target).href)
      return mod.default ?? mod
    } catch (error) {
      if (!RESOLVE_FALLBACK_CODES.has(error?.code)) throw error
    }
  }
  return undefined
}

function unwrapVolatile(value) {
  if (typeof value === 'object' && value !== null && typeof value.get === 'function') {
    return value.get()
  }
  return value
}

/**
 * Snapshot live normalized config from either a plain object or Cordis `.volatile()`
 * field references.
 * @param {unknown} rawConfig
 */
export function readLiveConfig(rawConfig) {
  const root = unwrapVolatile(rawConfig)
  if (!isPlainObject(root)) return normalizeConfig(undefined)
  return normalizeConfig({
    enabled: unwrapVolatile(root.enabled),
    mode: unwrapVolatile(root.mode),
    responseIntrinsicHeightPx: unwrapVolatile(root.responseIntrinsicHeightPx),
    blockIntrinsicHeightPx: unwrapVolatile(root.blockIntrinsicHeightPx),
    hideKatexMathml: unwrapVolatile(root.hideKatexMathml),
    fixMarkdownDisplayMath: unwrapVolatile(root.fixMarkdownDisplayMath),
  })
}

/**
 * Resolve this plugin entry's `dsh-settings` namespace (`entry.options.id`) so
 * the browser only refreshes when our own profile entry changes.
 * @param {any} ctx
 * @returns {string}
 */
export function resolveSettingsNamespace(ctx) {
  try {
    const configEditor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : ctx?.configEditor
    const entries = typeof configEditor?.entries === 'function' ? configEditor.entries() : undefined
    const fiber = ctx?.fiber
    if (Array.isArray(entries) && fiber !== undefined) {
      const match = entries.find(row => row?.fiber?.ctx?.fiber === fiber || row?.fiber === fiber)
      const id = match?.options?.id
      if (typeof id === 'string' && id.length > 0) return id
    }
  } catch {
    // Fall back to default cordis.patch.yml entry id.
  }
  return DEFAULT_SETTINGS_NS
}

const z = await loadSchemastery()

export const name = 'chat-render-opt'

export const Config = typeof z?.object === 'function' ? z.object({
  enabled: z.boolean().default(DEFAULT_CONFIG.enabled)
    .description('Enable offscreen chat rendering containment, optional KaTeX MathML layout pruning, and Document Preview display-math compatibility.')
    .volatile(),
  mode: z.union([
    z.const('block-only'),
    z.const('balanced'),
  ]).default(DEFAULT_CONFIG.mode)
    .description('block-only (default) isolates inner Markdown blocks with smaller per-block first-scroll height adjustments and lower scroll-geometry drift; balanced also isolates whole eligible replies (including fenced math blocks) for maximum speedup on very long prose/math turns.')
    .volatile(),
  responseIntrinsicHeightPx: z.natural().min(100).max(5000).default(DEFAULT_CONFIG.responseIntrinsicHeightPx)
    .description('Initial intrinsic height estimate (px) for offscreen replies in balanced mode; exact rendered heights are cached automatically after first view.')
    .volatile(),
  blockIntrinsicHeightPx: z.natural().min(16).max(1000).default(DEFAULT_CONFIG.blockIntrinsicHeightPx)
    .description('Initial intrinsic height estimate (px) for offscreen Markdown blocks; exact rendered heights are cached automatically after first view.')
    .volatile(),
  hideKatexMathml: z.boolean().default(DEFAULT_CONFIG.hideKatexMathml)
    .description('Opt-in: hide KaTeX .katex-mathml layout boxes inside settled chat messages. Single-message TeX copy still works, but enabling this disables Ctrl+F inside formulas, drops TeX on cross-message native copy, and hides MathML from screen readers.')
    .volatile(),
  fixMarkdownDisplayMath: z.boolean().default(DEFAULT_CONFIG.fixMarkdownDisplayMath)
    .description('Fix multi-line $$ display-math blocks with glued delimiters (such as $$\\begin{aligned}...\\end{aligned}$$) in right-sidebar Markdown Document Preview so trailing Markdown renders instead of being swallowed into one errored math block.')
    .volatile(),
}) : undefined

/**
 * Upsert our boot global into the `webserver/index-inject` table without
 * disturbing any other plugin's entries.
 * @param {Array<{ kind: string, name?: string, value?: unknown }>} table
 * @param {ReturnType<typeof normalizeConfig>} config
 * @param {string} [settingsNs]
 */
export function applyBootConfigInjection(table, config, settingsNs = DEFAULT_SETTINGS_NS) {
  if (!Array.isArray(table)) return
  const payload = typeof settingsNs === 'string' && settingsNs.length > 0 && settingsNs !== DEFAULT_SETTINGS_NS
    ? { ...config, settingsNs }
    : config
  for (let i = table.length - 1; i >= 0; i -= 1) {
    const row = table[i]
    if (row?.kind === 'global' && row.name === BOOT_GLOBAL_NAME) {
      table[i] = { kind: 'global', name: BOOT_GLOBAL_NAME, value: payload }
      return
    }
  }
  table.push({ kind: 'global', name: BOOT_GLOBAL_NAME, value: payload })
}

export function apply(ctx, rawConfig) {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.on('webserver/index-inject', (table) => {
      applyBootConfigInjection(table, readLiveConfig(rawConfig), resolveSettingsNamespace(ctx))
    })
  })

  ctx.inject(['connection'], (connCtx) => {
    connCtx.effect(() => connCtx.connection.fetch.register({
      path: CONFIG_API_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        return Response.json(
          { ok: true, ns: resolveSettingsNamespace(ctx), config: readLiveConfig(rawConfig) },
          { status: 200, headers: NO_STORE_HEADERS },
        )
      },
    }), 'chat-render-opt: config endpoint')
  })
}
