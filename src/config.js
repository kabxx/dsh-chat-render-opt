/**
 * Shared configuration constants and pure normalization helpers for
 * `@kabxx/dsh-chat-render-opt`.
 *
 * Kept dependency-free so Host, Client bundle, and Node unit tests share one
 * single source of truth without leaking Host-only symbols into the client.
 */

export const PACKAGE_NAME = '@kabxx/dsh-chat-render-opt'
export const BOOT_GLOBAL_NAME = '__DSH_CHAT_RENDER_OPT__'
export const CONFIG_API_ROUTE = 'api/dsh-chat-render-opt/config'
export const DEFAULT_SETTINGS_NS = 'chat-render-opt'

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  mode: 'block-only',
  responseIntrinsicHeightPx: 800,
  blockIntrinsicHeightPx: 56,
  hideKatexMathml: false,
  fixMarkdownDisplayMath: true,
})

/**
 * Check whether a value is a non-null, non-array plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function asIntInRange(value, fallback, min, max) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max) {
    return value
  }
  return fallback
}

/**
 * Normalize raw plugin configuration with safe defaults and strict bounds.
 * @param {unknown} raw
 */
export function normalizeConfig(raw) {
  const input = isPlainObject(raw) ? raw : {}
  const mode = input.mode === 'balanced' || input.mode === 'block-only'
    ? input.mode
    : DEFAULT_CONFIG.mode

  return {
    enabled: asBoolean(input.enabled, DEFAULT_CONFIG.enabled),
    mode,
    responseIntrinsicHeightPx: asIntInRange(
      input.responseIntrinsicHeightPx,
      DEFAULT_CONFIG.responseIntrinsicHeightPx,
      100,
      5000,
    ),
    blockIntrinsicHeightPx: asIntInRange(
      input.blockIntrinsicHeightPx,
      DEFAULT_CONFIG.blockIntrinsicHeightPx,
      16,
      1000,
    ),
    hideKatexMathml: asBoolean(input.hideKatexMathml, DEFAULT_CONFIG.hideKatexMathml),
    fixMarkdownDisplayMath: asBoolean(input.fixMarkdownDisplayMath, DEFAULT_CONFIG.fixMarkdownDisplayMath),
  }
}
