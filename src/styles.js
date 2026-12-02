/**
 * Pure stylesheet builder for `@kabxx/dsh-chat-render-opt`.
 *
 * Design invariants verified against DSH Web frontend (`dsh-client-ui-chat` and
 * `dsh-client-ui-primitives`):
 * 1. Feature-gate all `content-visibility: auto` rules behind
 *    `@supports (content-visibility: auto) and (overflow-clip-margin: 1px)` so
 *    browsers lacking `overflow-clip-margin` support never degrade `contain: paint`
 *    to a 0px clip box.
 * 2. Use font-relative `overflow-clip-margin` (`2em` for prose/headings/ul/tables/math,
 *    `3em` for `<ol>`, footnote `<ol>`, and outer `balanced` replies) so multi-digit
 *    outside `<ol>` markers (`100.`), tall inline KaTeX formulas, `-3px` link borders,
 *    and `2px` focus rings remain unclipped at any `--dsh-content-font-size`.
 * 3. Never match bare unclassed `div` children (`copyKatexAsTex` appends a temporary
 *    unclassed `<div>` at `left:-100000px` to read `innerText`), never match `<JsonBlock>`
 *    unknown-block disclosures (identified by direct child `<button>`), never match
 *    generic `div[class]` fence wrappers (`_fenceSeat_*` may host third-party custom
 *    fence plugins like Mermaid/charts), and never match `blockquote` (preserves
 *    vertical margin collapsing).
 * 4. Inside `[data-chat-flow]`, `ChatView` always provides `renderCode` via
 *    `MarkdownDelegateProvider`, so every language-tagged fence (including ` ```math `)
 *    renders inside `[data-slot="conversation.chat.markdown.fence"]`.
 *    - Lists (`ul`/`ol`) exclude `.md-table-wide`, `.md-code-block`, and fence slots
 *      (preserving trailing-fence margin collapse and wide-table/sticky-code behavior).
 *    - Compact reasoning (`[data-markdown-variant="compact"]`) already disables wide
 *      table breakout and sticky code banners in DSH CSS, so it skips redundant
 *      `.md-table-wide` / `.md-code-block` checks.
 *    - `balanced` response-level containment excludes `.md-table-wide`, `.md-code-block`,
 *      and non-math custom fences (`[data-slot="conversation.chat.markdown.fence"] > :not(.katex-display)`),
 *      avoiding invalid nested `:has()` while keeping ` ```math ` replies eligible.
 * 5. Keep `hideKatexMathml` opt-in (`false` by default) and strictly scoped to
 *    settled chat `[data-chat-flow] [data-text-interaction-source]` containers without
 *    `!important` so Document Preview, Trajectory, cross-message copy, Ctrl+F inside
 *    formulas, and screen-reader accessibility are unaffected by default.
 */

import { normalizeConfig } from './config.js'

// Settled and interrupted Assistant MarkdownText roots (never streaming; excludes
// `<JsonBlock>` unknown blocks which always render a direct `<button>` toggle).
const NON_STREAMING_ASSISTANT_MD =
  '[data-chat-flow] [data-chat-flow-kind="assistant-step"] [data-slot="conversation.chat.node"] > div:not([data-streaming]) > div > div[class]:not([data-slot]):not(:has(> button))'

// Expanded settled reasoning uses `variant="compact"`, where DSH disables wide
// table breakout and sticky code block banners.
const SETTLED_REASONING_MD =
  '[data-chat-flow] [data-variant="think"][data-state="ok"][data-expanded] [data-markdown-variant="compact"]'

const EXPANDED_COMPACTION_MD =
  '[data-chat-flow] :is([data-chat-flow-kind="compaction"], [data-chat-flow-kind="manual-compaction"]) button[aria-expanded="true"] + div > div[class]'

const BODY_MARKDOWN_ROOTS = [
  NON_STREAMING_ASSISTANT_MD,
  EXPANDED_COMPACTION_MD,
]

const ALL_MARKDOWN_ROOTS = [
  NON_STREAMING_ASSISTANT_MD,
  SETTLED_REASONING_MD,
  EXPANDED_COMPACTION_MD,
]

const UNSAFE_BODY_LIST_DESCENDANTS =
  '.md-table-wide, .md-code-block, [data-slot="conversation.chat.markdown.fence"]'

const UNSAFE_COMPACT_LIST_DESCENDANTS =
  '[data-slot="conversation.chat.markdown.fence"]'

// Allow ` ```math ` fences (whose sole direct slot child is `.katex-display`) to
// remain eligible in `balanced` mode while excluding code blocks, wide tables,
// errored math fallbacks, and third-party custom fence plugins — without nesting
// `:has()` inside `:has()` (which CSS Selectors 4 forbids).
const UNSAFE_RESPONSE_DESCENDANTS =
  '.md-table-wide, .md-code-block, [data-slot="conversation.chat.markdown.fence"] > :not(.katex-display)'

function combineSelectors(roots, suffixes) {
  const out = []
  for (const root of roots) {
    for (const suffix of suffixes) {
      out.push(`${root} ${suffix}`)
    }
  }
  return out.join(',\n')
}

function indentBlock(text, spaces) {
  const pad = ' '.repeat(spaces)
  return text.split('\n').map(line => (line ? `${pad}${line}` : line)).join('\n')
}

/**
 * Build the complete CSS text for the supplied configuration.
 * Returns an empty string when `enabled` is `false`.
 * @param {unknown} rawConfig
 * @returns {string}
 */
export function buildRenderOptCss(rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return ''

  const supportedRules = []

  // 1a. General Markdown blocks inside settled/interrupted replies, expanded
  // settled reasoning, and expanded compaction summaries.
  const generalBlockSelectors = [
    combineSelectors(ALL_MARKDOWN_ROOTS, [
      '> :is(p, h1, h2, h3, h4, h5, h6, .katex-display)',
      '> div[class] > [data-slot="conversation.chat.markdown.fence"] > .katex-display',
    ]),
    combineSelectors(BODY_MARKDOWN_ROOTS, [
      `> ul:not(:has(${UNSAFE_BODY_LIST_DESCENDANTS}))`,
      '> div[class]:not(.md-table-wide):has(> table)',
    ]),
    combineSelectors([SETTLED_REASONING_MD], [
      `> ul:not(:has(${UNSAFE_COMPACT_LIST_DESCENDANTS}))`,
      '> div[class]:has(> table)',
    ]),
  ].join(',\n')

  supportedRules.push(
`${generalBlockSelectors} {
  content-visibility: auto;
  contain-intrinsic-size: auto ${config.blockIntrinsicHeightPx}px;
  overflow-clip-margin: 2em;
}`
  )

  // 1b. Ordered lists and footnote lists need wider left paint room (`3em`)
  // so 3-4 digit outside markers (`100.`) stay unclipped at any font size.
  const orderedListSelectors = [
    combineSelectors(BODY_MARKDOWN_ROOTS, [
      `> ol:not(:has(${UNSAFE_BODY_LIST_DESCENDANTS}))`,
      `> section[data-footnotes] > ol:not(:has(${UNSAFE_BODY_LIST_DESCENDANTS}))`,
    ]),
    combineSelectors([SETTLED_REASONING_MD], [
      `> ol:not(:has(${UNSAFE_COMPACT_LIST_DESCENDANTS}))`,
      `> section[data-footnotes] > ol:not(:has(${UNSAFE_COMPACT_LIST_DESCENDANTS}))`,
    ]),
  ].join(',\n')

  supportedRules.push(
`${orderedListSelectors} {
  content-visibility: auto;
  contain-intrinsic-size: auto ${config.blockIntrinsicHeightPx}px;
  overflow-clip-margin: 3em;
}`
  )

  // 2. Optional response-level containment (`balanced` mode only).
  if (config.mode === 'balanced') {
    supportedRules.push(
`${NON_STREAMING_ASSISTANT_MD}:not(:has(${UNSAFE_RESPONSE_DESCENDANTS})) {
  content-visibility: auto;
  contain-intrinsic-size: auto ${config.responseIntrinsicHeightPx}px;
  overflow-clip-margin: 3em;
}`
    )
  }

  const sections = [
`@supports (content-visibility: auto) and (overflow-clip-margin: 1px) {
${indentBlock(supportedRules.join('\n\n'), 2)}
}`
  ]

  // 3. Opt-in MathML layout pruning scoped strictly to settled chat markdown
  // containers that mount `copyKatexAsTex` (never global; no `!important`).
  if (config.hideKatexMathml) {
    sections.push(
`[data-chat-flow] [data-text-interaction-source] .katex .katex-mathml {
  display: none;
}`
    )
  }

  return `${sections.join('\n\n')}\n`
}
