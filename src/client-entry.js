/**
 * Client-side plugin entry for `@kabxx/dsh-chat-render-opt`.
 * Compiled into `dist/client.js` by `scripts/build-client.mjs` alongside
 * `src/config.js` and `src/styles.js`.
 */

import {
  BOOT_GLOBAL_NAME,
  CONFIG_API_ROUTE,
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS_NS,
  PACKAGE_NAME,
  isPlainObject,
  normalizeConfig,
} from './config.js'
import { buildRenderOptCss } from './styles.js'

const LIVE_SYNC_DEBOUNCE_MS = 120

function readBootGlobal() {
  if (typeof window === 'undefined') return undefined
  if (!Object.prototype.hasOwnProperty.call(window, BOOT_GLOBAL_NAME)) return undefined
  const value = window[BOOT_GLOBAL_NAME]
  return isPlainObject(value) ? value : undefined
}

function readSettingsNs(obj, fallback) {
  const candidate = obj?.settingsNs ?? obj?.ns
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : fallback
}

function applyStyleElement(styleEl, rawConfig) {
  const css = buildRenderOptCss(rawConfig)
  if (styleEl.textContent !== css) {
    styleEl.textContent = css
  }
}

async function fetchHostConfig(signal) {
  const transportFetch = typeof globalThis !== 'undefined'
    && typeof globalThis.__DSH_TRANSPORT__?.fetch === 'function'
    ? globalThis.__DSH_TRANSPORT__.fetch
    : undefined

  let response
  if (transportFetch) {
    response = await transportFetch(CONFIG_API_ROUTE, {
      method: 'GET',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    })
  } else if (typeof fetch === 'function') {
    let configUrl = CONFIG_API_ROUTE
    try {
      if (typeof document.baseURI === 'string' && document.baseURI.length > 0 && typeof URL === 'function') {
        configUrl = new URL(CONFIG_API_ROUTE, document.baseURI).href
      }
    } catch {
      // Fall back to relative route if baseURI is unavailable or non-URL.
    }
    response = await fetch(configUrl, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      ...(signal ? { signal } : {}),
    })
  } else {
    return { ok: false }
  }

  if (!response || !response.ok) return { ok: false }
  const payload = await response.json()
  if (!payload?.ok || !isPlainObject(payload.config)) return { ok: false }
  const ns = readSettingsNs(payload, undefined)
  return { ok: true, config: normalizeConfig(payload.config), ns }
}

export function apply(ctx) {
  if (typeof document === 'undefined') return

  let activeStyleEl
  let activeController
  let generation = 0
  let hasApplied = false
  let hasHostConfig = false
  let bootedFromGlobal = false
  let settingsNs = DEFAULT_SETTINGS_NS

  function refreshFromHost(fallbackToDefault) {
    const styleEl = activeStyleEl
    if (!styleEl || !styleEl.isConnected) return
    activeController?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    activeController = controller
    const reqGen = ++generation

    fetchHostConfig(controller?.signal)
      .then((result) => {
        if (!styleEl.isConnected || styleEl !== activeStyleEl || reqGen !== generation) return
        if (result.ok) {
          hasApplied = true
          hasHostConfig = true
          if (result.ns) settingsNs = result.ns
          applyStyleElement(styleEl, result.config)
        } else if (fallbackToDefault && !hasApplied) {
          hasApplied = true
          applyStyleElement(styleEl, DEFAULT_CONFIG)
        }
      })
      .catch(() => {
        if (!styleEl.isConnected || styleEl !== activeStyleEl || reqGen !== generation) return
        if (controller?.signal?.aborted) return
        if (fallbackToDefault && !hasApplied) {
          hasApplied = true
          applyStyleElement(styleEl, DEFAULT_CONFIG)
        }
      })
  }

  ctx.effect(() => {
    const styleEl = document.createElement('style')
    styleEl.setAttribute('data-plugin', PACKAGE_NAME)
    styleEl.setAttribute('data-chat-render-opt', 'active')
    activeStyleEl = styleEl
    hasApplied = false
    hasHostConfig = false
    bootedFromGlobal = false
    settingsNs = DEFAULT_SETTINGS_NS

    const bootConfig = readBootGlobal()
    if (bootConfig !== undefined) {
      hasApplied = true
      hasHostConfig = true
      bootedFromGlobal = true
      settingsNs = readSettingsNs(bootConfig, DEFAULT_SETTINGS_NS)
      applyStyleElement(styleEl, bootConfig)
      document.head.appendChild(styleEl)
    } else {
      // Avoid flashing default CSS before Host config arrives on HMR activation
      // (e.g., when user configured `enabled: false` or custom mode/heights).
      document.head.appendChild(styleEl)
      refreshFromHost(true)
    }

    return () => {
      generation += 1
      activeController?.abort()
      activeController = undefined
      if (activeStyleEl === styleEl) {
        activeStyleEl = undefined
      }
      styleEl.remove()
      // Clear cached boot global on teardown so a later HMR re-enable without
      // page refresh fetches fresh Host settings instead of reusing stale boot data.
      try {
        if (typeof window !== 'undefined' && Object.prototype.hasOwnProperty.call(window, BOOT_GLOBAL_NAME)) {
          delete window[BOOT_GLOBAL_NAME]
        }
      } catch {
        // Ignore if host froze or locked the window property.
      }
    }
  }, 'chat-render-opt: stylesheet')

  // Passively subscribe to Host settings updates when `remote` becomes available
  // (not listed in `dsh.client.inject`, so startup is never delayed).
  if (typeof ctx.inject === 'function') {
    ctx.inject(['remote'], (remoteCtx) => {
      remoteCtx.effect(() => {
        const disposers = []
        let timer
        let skippedInitialReset = false
        const scheduleRefresh = () => {
          if (timer !== undefined) clearTimeout(timer)
          timer = setTimeout(() => {
            timer = undefined
            refreshFromHost(false)
          }, LIVE_SYNC_DEBOUNCE_MS)
        }
        const onDocumentUpdated = (ns) => {
          // Ignore updates to unrelated settings namespaces (models, account, shell, etc.).
          if (typeof ns === 'string' && ns.length > 0 && ns !== settingsNs) return
          scheduleRefresh()
        }
        const onConnectionReset = () => {
          // DSH emits `connection/reset` on the very first connection (generation 1).
          // Skip that cold-start event when we already hold authoritative Host config,
          // while still refreshing on any subsequent reconnect (generation > 1) or if
          // initial boot fetch failed.
          const connection = typeof remoteCtx.get === 'function'
            ? remoteCtx.get('connection')
            : remoteCtx.connection
          const genId = connection?.generation?.getSnapshot?.()?.id
          if (typeof genId === 'number') {
            if (genId <= 1 && hasHostConfig) return
          } else if (bootedFromGlobal && !skippedInitialReset) {
            skippedInitialReset = true
            return
          }
          scheduleRefresh()
        }
        if (typeof remoteCtx.remote?.$on === 'function') {
          disposers.push(remoteCtx.remote.$on('settings/document-updated', onDocumentUpdated))
        }
        if (typeof remoteCtx.on === 'function') {
          disposers.push(remoteCtx.on('connection/reset', onConnectionReset))
        }
        return () => {
          if (timer !== undefined) clearTimeout(timer)
          for (const dispose of disposers) {
            if (typeof dispose === 'function') dispose()
          }
        }
      }, 'chat-render-opt: live config sync')
    })
  }
}
