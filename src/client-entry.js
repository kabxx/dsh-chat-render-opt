/**
 * Client-side plugin entry for `@kabxx/dsh-chat-render-opt`.
 * Compiled into `dist/client.js` by `scripts/build-client.mjs` alongside
 * `src/config.js`, `src/styles.js`, and `src/markdown-math.js`.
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
import {
  DOCUMENT_PREVIEW_SLOT_NAME,
  MARKDOWN_PREVIEW_KEY,
  collectAbdicatedMarkdownEntries,
  createMarkdownMathCompatWrapper,
  findBestBuiltinMarkdownDelegate,
  pickShadowPriority,
} from './markdown-math.js'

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

export function apply(ctx, runtime) {
  if (typeof document === 'undefined') return

  const React = runtime?.React
  let activeStyleEl
  let activeController
  let generation = 0
  let hasApplied = false
  let hasHostConfig = false
  let pendingFallback = false
  let bootedFromGlobal = false
  let settingsNs = DEFAULT_SETTINGS_NS
  let fixMathActive = false
  const fixMathListeners = new Set()

  function setFixMathActive(next) {
    const value = Boolean(next)
    if (fixMathActive === value) return
    fixMathActive = value
    for (const listener of [...fixMathListeners]) {
      listener()
    }
  }

  function applyConfig(styleEl, rawConfig) {
    const normalized = normalizeConfig(rawConfig)
    applyStyleElement(styleEl, normalized)
    setFixMathActive(normalized.enabled && normalized.fixMarkdownDisplayMath)
  }

  function refreshFromHost(fallbackToDefault) {
    const styleEl = activeStyleEl
    if (!styleEl || !styleEl.isConnected) return
    const shouldFallback = Boolean(fallbackToDefault) || (!hasApplied && pendingFallback)
    pendingFallback = !hasApplied && shouldFallback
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
          pendingFallback = false
          if (result.ns) settingsNs = result.ns
          applyConfig(styleEl, result.config)
        } else if (shouldFallback && !hasApplied) {
          hasApplied = true
          pendingFallback = false
          applyConfig(styleEl, DEFAULT_CONFIG)
        }
      })
      .catch(() => {
        if (!styleEl.isConnected || styleEl !== activeStyleEl || reqGen !== generation) return
        if (controller?.signal?.aborted) return
        if (shouldFallback && !hasApplied) {
          hasApplied = true
          pendingFallback = false
          applyConfig(styleEl, DEFAULT_CONFIG)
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
    pendingFallback = false
    bootedFromGlobal = false
    settingsNs = DEFAULT_SETTINGS_NS
    setFixMathActive(false)

    const bootConfig = readBootGlobal()
    if (bootConfig !== undefined) {
      hasApplied = true
      hasHostConfig = true
      bootedFromGlobal = true
      settingsNs = readSettingsNs(bootConfig, DEFAULT_SETTINGS_NS)
      applyConfig(styleEl, bootConfig)
      document.head.appendChild(styleEl)
    } else {
      // Avoid flashing default CSS or slot registration before Host config arrives
      // on HMR activation (e.g., when user configured `enabled: false` or custom options).
      document.head.appendChild(styleEl)
      refreshFromHost(true)
    }

    return () => {
      generation += 1
      pendingFallback = false
      activeController?.abort()
      activeController = undefined
      if (activeStyleEl === styleEl) {
        activeStyleEl = undefined
      }
      setFixMathActive(false)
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

  // Passively wrap right-sidebar Markdown Document Preview when `slots` and
  // React are available (not listed in `dsh.client.inject`, so startup is never
  // delayed and Document Preview is never dragged into stage-1 prefetch).
  const canWrapSlots = React
    && typeof React.createElement === 'function'
    && typeof React.useMemo === 'function'

  if (canWrapSlots && typeof ctx.inject === 'function') {
    ctx.inject(['slots'], (slotsCtx) => {
      const slots = slotsCtx.slots
      if (
        !slots
        || typeof slots.inject !== 'function'
        || typeof slots.register !== 'function'
        || typeof slots.entries !== 'function'
      ) {
        return
      }

      const knownAbdicated = new WeakSet()
      const MarkdownMathCompatWrapper = createMarkdownMathCompatWrapper(
        React,
        slots,
        () => fixMathActive,
        knownAbdicated,
      )

      slotsCtx.effect(() => slots.inject(DOCUMENT_PREVIEW_SLOT_NAME, () => {
        let unregister
        let registeredPriority
        let registeredLocale
        let selfAbdicated = false
        let disposed = false
        let syncing = false
        let resyncNeeded = false
        const disposeRegistration = () => {
          if (!unregister) return
          const dispose = unregister
          unregister = undefined
          registeredPriority = undefined
          registeredLocale = undefined
          dispose()
        }
        const sync = () => {
          if (disposed) return
          if (syncing) {
            resyncNeeded = true
            return
          }
          syncing = true
          try {
            do {
              resyncNeeded = false
              const entries = slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
              const liveWinners = typeof slots.entriesOfSlot === 'function'
                ? slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)
                : undefined
              const retired = collectAbdicatedMarkdownEntries(entries, liveWinners, knownAbdicated)
              const delegate = findBestBuiltinMarkdownDelegate(entries, MarkdownMathCompatWrapper, retired)
              const shouldRegister = !disposed && !selfAbdicated && fixMathActive && delegate !== undefined
              if (shouldRegister) {
                const targetPriority = delegate.options?.priority ?? 0
                const targetLocale = delegate.locale
                const hasLiveBetween = unregister !== undefined && entries.some((entry) => {
                  if (entry?.options?.key !== MARKDOWN_PREVIEW_KEY) return false
                  if (entry.component === MarkdownMathCompatWrapper) return false
                  if (retired.has(entry)) return false
                  const prio = entry.options?.priority ?? 0
                  return prio > registeredPriority && prio < targetPriority
                })
                const isAligned = unregister !== undefined
                  && registeredLocale === targetLocale
                  && typeof registeredPriority === 'number'
                  && registeredPriority > targetPriority - 1
                  && registeredPriority < targetPriority
                  && !hasLiveBetween
                if (!isAligned) {
                  const priority = pickShadowPriority(
                    entries,
                    targetPriority,
                    MarkdownMathCompatWrapper,
                    retired,
                  )
                  if (priority === undefined) {
                    disposeRegistration()
                    continue
                  }
                  if (unregister) {
                    disposeRegistration()
                  }
                  try {
                    const registerOptions = {
                      name: DOCUMENT_PREVIEW_SLOT_NAME,
                      key: MARKDOWN_PREVIEW_KEY,
                      priority,
                      ...(targetLocale !== undefined ? { locale: targetLocale } : {}),
                    }
                    unregister = slots.register(registerOptions, MarkdownMathCompatWrapper)
                    registeredPriority = priority
                    registeredLocale = targetLocale
                  } catch {
                    // Keep chat CSS optimization isolated if a host slot contract ever diverges.
                    unregister = undefined
                    registeredPriority = undefined
                    registeredLocale = undefined
                  }
                }
              } else {
                disposeRegistration()
              }
            } while (resyncNeeded && !disposed)
          } finally {
            syncing = false
          }
        }

        const unsubSlot = typeof slots.subscribe === 'function'
          ? slots.subscribe(DOCUMENT_PREVIEW_SLOT_NAME, sync)
          : undefined
        const unsubError = typeof slots.onEntryError === 'function'
          ? slots.onEntryError((key, registration, _error, info) => {
            if (key !== DOCUMENT_PREVIEW_SLOT_NAME || !info?.abdicated || !registration) return
            knownAbdicated.add(registration)
            if (registration.component === MarkdownMathCompatWrapper) {
              selfAbdicated = true
            }
            sync()
          })
          : undefined
        fixMathListeners.add(sync)
        sync()

        return () => {
          disposed = true
          fixMathListeners.delete(sync)
          if (typeof unsubError === 'function') unsubError()
          if (typeof unsubSlot === 'function') unsubSlot()
          disposeRegistration()
        }
      }), 'chat-render-opt: markdown display math compat')
    })
  }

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
            refreshFromHost(!hasApplied)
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
