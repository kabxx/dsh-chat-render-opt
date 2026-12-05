/**
 * Pure multi-line display-math compatibility normalizer and Document Preview
 * slot delegation helpers for `@kabxx/dsh-chat-render-opt`.
 *
 * Background:
 * DSH's Markdown renderer (`micromark-extension-math@3.1.0` + `mathCompatibility()`)
 * handles single-line `$$...$$` and multi-line `\[...\]`, as well as standard
 * fenced multi-line `$$` blocks whose opening and closing `$$` each sit on their
 * own line. However, when a multi-line display-math block has delimiters glued to
 * TeX content — e.g. `$$\begin{aligned}...\end{aligned}$$` — `micromark-extension-math`
 * treats `\begin{aligned}` as discarded fence `meta` and fails to recognize
 * `\end{aligned}$$` as a closing fence, swallowing the remainder of the document
 * into one broken `math` AST node.
 *
 * This module splits glued multi-line `$$` delimiters onto standalone lines in
 * memory before delegating to DSH's native `MarkdownBody`, while strictly
 * preserving YAML frontmatter, UTF-8 BOM, fenced/indented code blocks, HTML
 * verbatim blocks (CommonMark §4.6 Types 1–7), thematic breaks, Setext/ATX
 * headings, arbitrary blockquote/list container nesting (CommonMark §5),
 * single-line `$$...$$`, escaped `\$`, and original line endings.
 */

export const DOCUMENT_PREVIEW_SLOT_NAME = 'sidebar.right.tab.document'
export const MARKDOWN_PREVIEW_KEY = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown'
export const MARKDOWN_PREVIEW_LOCALE = 'documentMarkdown'

// Matches DSH's `frontmatter.ts` (`splitFrontmatter`) verbatim so leading YAML
// frontmatter is never altered before `MarkdownBody` splits it.
const LEADING_FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u

const CODE_FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/
const LIST_MARKER_CORE_RE = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/
const THEMATIC_BREAK_RE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/
// CommonMark 0.31.2 §4.6 HTML blocks (Types 1–7):
const HTML_TYPE1_OPEN_RE = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i
const HTML_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i
const HTML_TYPE4_OPEN_RE = /^<![a-z]/i
const HTML_TYPE6_OPEN_RE = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i
const HTML_TYPE7_OPEN_RE = /^<[a-z][a-z0-9-]*(?:[ \t]+[a-z_:][a-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$/i
const HTML_TYPE7_CLOSE_RE = /^<\/[a-z][a-z0-9-]*[ \t]*>[ \t]*$/i

function countPrecedingBackslashes(str, index) {
  let count = 0
  let i = index - 1
  while (i >= 0 && str[i] === '\\') {
    count += 1
    i -= 1
  }
  return count
}

function splitLinesPreservingEol(text) {
  const lines = []
  const eols = []
  let start = 0
  const n = text.length
  for (let i = 0; i < n; i += 1) {
    const ch = text[i]
    if (ch === '\r') {
      lines.push(text.slice(start, i))
      if (text[i + 1] === '\n') {
        eols.push('\r\n')
        i += 1
      } else {
        eols.push('\r')
      }
      start = i + 1
    } else if (ch === '\n') {
      lines.push(text.slice(start, i))
      eols.push('\n')
      start = i + 1
    }
  }
  if (start < n || lines.length === 0) {
    lines.push(text.slice(start))
    eols.push('')
  }
  return { lines, eols }
}

/**
 * Inspect leading whitespace from a CommonMark column-aware line cursor
 * without mutating the cursor.
 *
 * @param {{ line: string, index: number, col: number, virtualSpaces: number }} cursor
 */
function peekWs(cursor) {
  const line = cursor.line
  let i = cursor.index
  let c = cursor.col
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) {
    if (line[i] === '\t') {
      c += 4 - (c % 4)
    } else {
      c += 1
    }
    i += 1
  }
  return {
    cols: cursor.virtualSpaces + (c - cursor.col),
    ws: line.slice(cursor.index, i),
    restIndex: i,
    restCol: c,
    isBlank: i >= line.length,
  }
}

/**
 * Advance `cursor` by exactly `neededCols` columns of leading whitespace,
 * splitting a straddling tab into remaining `virtualSpaces` per CommonMark §2.2.
 */
function consumeWsCols(cursor, neededCols) {
  let remaining = neededCols
  let virtualSpaces = cursor.virtualSpaces
  if (virtualSpaces > 0) {
    const used = Math.min(virtualSpaces, remaining)
    virtualSpaces -= used
    remaining -= used
  }
  let index = cursor.index
  let col = cursor.col
  const line = cursor.line
  while (remaining > 0 && index < line.length) {
    const ch = line[index]
    if (ch === ' ') {
      index += 1
      col += 1
      remaining -= 1
    } else if (ch === '\t') {
      const tabWidth = 4 - (col % 4)
      index += 1
      col += tabWidth
      if (tabWidth <= remaining) {
        remaining -= tabWidth
      } else {
        virtualSpaces = tabWidth - remaining
        remaining = 0
      }
    } else {
      break
    }
  }
  return { line, index, col, virtualSpaces }
}

/**
 * Match a single CommonMark blockquote marker (`>` with 0–3 leading columns and
 * an optional single space — or 1 virtual column from a tab — after `>`).
 */
function matchBlockquoteStep(cursor) {
  const ws = peekWs(cursor)
  if (ws.isBlank || ws.cols > 3 || cursor.line[ws.restIndex] !== '>') {
    return null
  }
  let index = ws.restIndex + 1
  let col = ws.restCol + 1
  let virtualSpaces = 0
  if (index < cursor.line.length && cursor.line[index] === ' ') {
    index += 1
    col += 1
  } else if (index < cursor.line.length && cursor.line[index] === '\t') {
    const tabWidth = 4 - (col % 4)
    index += 1
    col += tabWidth
    virtualSpaces = tabWidth - 1
  }
  return { line: cursor.line, index, col, virtualSpaces }
}

/**
 * Match an ordered CommonMark container stack (`blockquote` / `list` frames)
 * against `line`.
 *
 * Returns how many outer containers matched (`matchedCount`) and the cursor
 * right after the last matched container.
 */
function matchContainerStack(line, stack) {
  let cursor = { line, index: 0, col: 0, virtualSpaces: 0 }
  let matchedCount = 0

  for (let idx = 0; idx < stack.length; idx += 1) {
    const frame = stack[idx]
    if (frame.kind === 'blockquote') {
      const nextCursor = matchBlockquoteStep(cursor)
      if (!nextCursor) break
      cursor = nextCursor
      matchedCount += 1
    } else {
      const ws = peekWs(cursor)
      if (ws.isBlank) {
        cursor = { line, index: line.length, col: ws.restCol, virtualSpaces: 0 }
        matchedCount += 1
      } else if (ws.cols >= frame.requiredIndent) {
        cursor = consumeWsCols(cursor, frame.requiredIndent)
        matchedCount += 1
      } else {
        break
      }
    }
  }

  return { matchedCount, cursor }
}

/**
 * Build a tab-free CommonMark continuation-line prefix that re-enters every
 * container in `containers` at the exact column depth `extraCols` (`0 <= extraCols <= 3`).
 *
 * Emitting pure ASCII spaces and `'> '` (never raw `\t` characters from earlier
 * lines) guarantees modulo-4 tab-stop shifts can never inflate indentation into
 * a 4-column indented code block or misalign a generated closing `$$` fence.
 */
function buildContinuationPrefix(containers, extraCols) {
  let out = ''
  for (const frame of containers) {
    out += frame.kind === 'blockquote' ? '> ' : ' '.repeat(frame.requiredIndent)
  }
  if (extraCols > 0) {
    out += ' '.repeat(extraCols)
  }
  return out
}

/**
 * Match a CommonMark 0.31.2 §4.6 HTML block start on `effectiveRest`.
 * Returns `null` when not an HTML block start, or `{ closedOnSameLine, kind, isType7 }`.
 */
function matchHtmlBlockOpen(effectiveRest, allowType7) {
  if (effectiveRest[0] !== '<') return null
  // Type 1: <pre>, <script>, <style>, <textarea> (closed by ANY of the four end tags).
  if (HTML_TYPE1_OPEN_RE.test(effectiveRest)) {
    return { kind: 'type1', closedOnSameLine: HTML_TYPE1_CLOSE_RE.test(effectiveRest), isType7: false }
  }
  // Type 2: HTML comment `<!-- ... -->`.
  if (effectiveRest.startsWith('<!--')) {
    return { kind: 'type2', closedOnSameLine: effectiveRest.includes('-->'), isType7: false }
  }
  // Type 3: Processing instruction `<? ... ?>`.
  if (effectiveRest.startsWith('<?')) {
    return { kind: 'type3', closedOnSameLine: effectiveRest.includes('?>'), isType7: false }
  }
  // Type 4: Declaration `<!A ... >`.
  if (HTML_TYPE4_OPEN_RE.test(effectiveRest)) {
    return { kind: 'type4', closedOnSameLine: effectiveRest.includes('>'), isType7: false }
  }
  // Type 5: CDATA `<![CDATA[ ... ]]>`.
  if (effectiveRest.startsWith('<![CDATA[')) {
    return { kind: 'type5', closedOnSameLine: effectiveRest.includes(']]>'), isType7: false }
  }
  // Type 6: Standard block-level HTML tags (terminated by a blank line).
  if (HTML_TYPE6_OPEN_RE.test(effectiveRest)) {
    return { kind: 'until-blank', closedOnSameLine: false, isType7: false }
  }
  // Type 7: Complete single open/close tag on its own line (cannot interrupt a paragraph).
  if (allowType7 && (HTML_TYPE7_OPEN_RE.test(effectiveRest) || HTML_TYPE7_CLOSE_RE.test(effectiveRest))) {
    return { kind: 'until-blank', closedOnSameLine: false, isType7: true }
  }
  return null
}

function isHtmlBlockClose(kind, textAfterContainers) {
  switch (kind) {
    case 'type1': return HTML_TYPE1_CLOSE_RE.test(textAfterContainers)
    case 'type2': return textAfterContainers.includes('-->')
    case 'type3': return textAfterContainers.includes('?>')
    case 'type4': return textAfterContainers.includes('>')
    case 'type5': return textAfterContainers.includes(']]>')
    default: return false
  }
}

function hasUnescapedDollarFence(str, fenceLen) {
  const n = str.length
  for (let i = 0; i < n; i += 1) {
    if (str[i] !== '$') continue
    let end = i + 1
    while (end < n && str[end] === '$') end += 1
    let runStart = i
    let runLen = end - i
    if (countPrecedingBackslashes(str, runStart) % 2 === 1) {
      runStart += 1
      runLen -= 1
    }
    if (runLen >= fenceLen) return true
    i = end - 1
  }
  return false
}

function parseCodeFenceOpen(rest) {
  const m = CODE_FENCE_OPEN_RE.exec(rest)
  if (!m) return null
  const marker = m[1]
  const char = marker[0]
  const info = m[2]
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null
  return { char, length: marker.length }
}

function isCodeFenceClose(rest, fence) {
  if (!rest.startsWith(fence.char)) return false
  let i = 0
  while (i < rest.length && rest[i] === fence.char) i += 1
  if (i < fence.length) return false
  while (i < rest.length) {
    if (rest[i] !== ' ' && rest[i] !== '\t') return false
    i += 1
  }
  return true
}

function parseLeadingDollarFence(rest) {
  if (!rest.startsWith('$$')) return null
  let end = 2
  while (end < rest.length && rest[end] === '$') end += 1
  return {
    fence: rest.slice(0, end),
    fenceLen: end,
    afterOpen: rest.slice(end),
  }
}

const MATH_DELIMITER_BLANK_RE = /^[ \t\u00A0\u3000]*$/
const MATH_CLOSING_TRAILING_WS_RE = /[ \t\u00A0\u3000]+$/
const NON_ASCII_MATH_WS_RE = /[\u00A0\u3000]/

/**
 * Inspect a line inside an open multi-line `$$` block (after its enclosing
 * container stack has already been matched) to see whether it closes the block.
 */
function matchClosingDollarLine(line, cursor, fenceLen) {
  const probe = peekWs(cursor)
  if (probe.isBlank) return null

  const restRaw = line.slice(probe.restIndex)
  const restTrimmed = restRaw.replace(MATH_CLOSING_TRAILING_WS_RE, '')
  if (restTrimmed.length === 0) return null

  // Case 1: Standalone closing fence (only `$` >= fenceLen, with valid container indent).
  // Also tolerate accidental trailing NBSP / CJK full-width space (`\u00A0`, `\u3000`)
  // and mark it for trimming so micromark actually closes the display-math block.
  if (restTrimmed[0] === '$') {
    let i = 0
    while (i < restTrimmed.length && restTrimmed[i] === '$') i += 1
    if (i === restTrimmed.length && i >= fenceLen && probe.cols <= 3) {
      const trailingWs = restRaw.slice(restTrimmed.length)
      return {
        kind: 'standalone',
        closeFence: restTrimmed,
        prefixBeforeClose: line.slice(0, probe.restIndex),
        hasTrailingNonAsciiWs: NON_ASCII_MATH_WS_RE.test(trailingWs),
      }
    }
  }

  // Case 2: Glued closing fence at the end of a non-empty line, e.g. `\end{aligned}$$`.
  const afterContainer = line.slice(cursor.index)
  const fullTrimmedRight = afterContainer.replace(MATH_CLOSING_TRAILING_WS_RE, '')
  let dollarStart = fullTrimmedRight.length
  while (dollarStart > 0 && fullTrimmedRight[dollarStart - 1] === '$') {
    dollarStart -= 1
  }
  let totalDollars = fullTrimmedRight.length - dollarStart
  if (totalDollars > 0 && countPrecedingBackslashes(fullTrimmedRight, dollarStart) % 2 === 1) {
    // First `$` is escaped (`\$`); remaining `$` characters are unescaped.
    dollarStart += 1
    totalDollars -= 1
  }
  if (totalDollars < fenceLen) return null

  const beforeCloseInContainer = fullTrimmedRight.slice(0, dollarStart)
  const beforeCloseTrimmedLeft = beforeCloseInContainer.replace(/^[ \t]+/, '')
  if (beforeCloseTrimmedLeft.length === 0) return null

  // Do not misinterpret a self-contained single-line display formula (`$$a = b$$`)
  // as the closing line of an earlier unclosed block.
  const leading = parseLeadingDollarFence(beforeCloseTrimmedLeft)
  if (leading && leading.fenceLen >= fenceLen) return null

  const rawDollarStart = cursor.index + dollarStart
  return {
    kind: 'glued',
    rawBeforeClose: line.slice(0, rawDollarStart).replace(/[ \t]+$/, ''),
    closeFence: fullTrimmedRight.slice(dollarStart),
  }
}

function cloneContainers(containers) {
  return containers.map((frame) => (
    frame.kind === 'blockquote'
      ? { kind: 'blockquote' }
      : { kind: 'list', requiredIndent: frame.requiredIndent, emptyFirstLine: false }
  ))
}

/**
 * Normalize multi-line `$$` display-math blocks whose opening or closing `$$`
 * delimiters share a line with TeX content (such as `$$\begin{aligned}...\end{aligned}$$`)
 * so DSH's `micromark-extension-math` parses them cleanly instead of swallowing
 * subsequent Markdown.
 *
 * Returns the exact input string reference when no normalization is needed.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeMarkdownDisplayMath(text) {
  if (typeof text !== 'string' || !text.includes('$$')) return text

  let leadingPrefix = ''
  let body = text
  const fmMatch = LEADING_FRONTMATTER_RE.exec(text)
  if (fmMatch) {
    leadingPrefix = fmMatch[0]
    body = text.slice(leadingPrefix.length)
    if (!body.includes('$$')) return text
  } else if (text.startsWith('\uFEFF')) {
    // micromark ignores a leading UTF-8 BOM even without YAML frontmatter.
    leadingPrefix = '\uFEFF'
    body = text.slice(1)
  }

  const { lines, eols } = splitLinesPreservingEol(body)
  const out = lines.slice()
  let changed = false

  /** @type {Array<{ kind: 'blockquote' } | { kind: 'list', requiredIndent: number, emptyFirstLine: boolean }>} */
  let containers = []
  /** @type {{ char: string, length: number, containers: typeof containers } | null} */
  let activeCodeFence = null
  /** @type {{ kind: 'type1' | 'type2' | 'type3' | 'type4' | 'type5' | 'until-blank', containers: typeof containers } | null} */
  let activeHtmlBlock = null
  let inParagraph = false

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]

    // 1. Active fenced code block: remains open only while all enclosing
    // containers stay matched (exiting an enclosing list/blockquote ends it).
    if (activeCodeFence) {
      const matched = matchContainerStack(rawLine, activeCodeFence.containers)
      if (matched.matchedCount === activeCodeFence.containers.length) {
        const ws = peekWs(matched.cursor)
        if (!ws.isBlank && ws.cols <= 3 && isCodeFenceClose(rawLine.slice(ws.restIndex), activeCodeFence)) {
          activeCodeFence = null
        }
        inParagraph = false
        continue
      }
      activeCodeFence = null
    }

    // 2. Active CommonMark HTML block (Types 1–7): remains open only while all
    // enclosing containers stay matched; Type 6/7 closes only on a blank line
    // at that exact container depth (so deeper `> >` stays inside depth-1 HTML).
    if (activeHtmlBlock) {
      const matched = matchContainerStack(rawLine, activeHtmlBlock.containers)
      if (matched.matchedCount === activeHtmlBlock.containers.length) {
        const ws = peekWs(matched.cursor)
        if (activeHtmlBlock.kind === 'until-blank') {
          if (ws.isBlank) {
            activeHtmlBlock = null
          }
          inParagraph = false
          continue
        }
        if (isHtmlBlockClose(activeHtmlBlock.kind, rawLine.slice(matched.cursor.index))) {
          activeHtmlBlock = null
        }
        inParagraph = false
        continue
      }
      activeHtmlBlock = null
    }

    // 3. Match currently open container stack.
    const existing = matchContainerStack(rawLine, containers)
    let cursor = existing.cursor
    const wsAfterExisting = peekWs(cursor)

    if (wsAfterExisting.isBlank) {
      containers.length = existing.matchedCount
      // CommonMark §5.2: an empty list item cannot begin with a blank line.
      while (
        containers.length > 0
        && containers[containers.length - 1].kind === 'list'
        && containers[containers.length - 1].emptyFirstLine
      ) {
        containers.pop()
      }
      inParagraph = false
      continue
    }

    const prevContainers = containers
    const exitedContainer = existing.matchedCount < containers.length
    const wasInParagraph = inParagraph
    if (exitedContainer) {
      containers = containers.slice(0, existing.matchedCount)
      inParagraph = false
    }
    const canLazyContinue = exitedContainer && wasInParagraph
    for (const frame of containers) {
      if (frame.kind === 'list') frame.emptyFirstLine = false
    }

    // 4. Open any new nested container blocks (blockquotes & list items) on
    // this line while enforcing CommonMark thematic-break, Setext-underline,
    // and paragraph-interruption precedence.
    let openedNewContainer = false
    let lineFinished = false
    while (true) {
      const ws = peekWs(cursor)
      if (ws.isBlank) {
        inParagraph = false
        lineFinished = true
        break
      }

      if (ws.cols >= 4) {
        if (inParagraph) {
          // CommonMark §4.4: an indented code block cannot interrupt a paragraph.
        } else if (canLazyContinue && !openedNewContainer) {
          // Lazy continuation of the open paragraph inside `prevContainers`.
          containers = prevContainers
          inParagraph = true
        } else {
          inParagraph = false
        }
        lineFinished = true
        break
      }

      const rest = rawLine.slice(ws.restIndex)

      // 4a. Blockquote marker (`>`).
      if (rest[0] === '>') {
        const nextCursor = matchBlockquoteStep(cursor)
        if (nextCursor) {
          cursor = nextCursor
          containers.push({ kind: 'blockquote' })
          openedNewContainer = true
          inParagraph = false
          continue
        }
      }

      // 4b. Setext heading underline (takes precedence over thematic break and list;
      // cannot be a lazy continuation line per CommonMark §4.3).
      if (inParagraph && SETEXT_UNDERLINE_RE.test(rest)) {
        inParagraph = false
        lineFinished = true
        break
      }

      // 4c. Thematic break (`- - -`, `* * *`, `---`, etc. — takes precedence over list).
      if (THEMATIC_BREAK_RE.test(rest)) {
        inParagraph = false
        lineFinished = true
        break
      }

      // 4d. List item marker (CommonMark §5.2).
      const markerMatch = LIST_MARKER_CORE_RE.exec(rest)
      if (markerMatch) {
        const marker = markerMatch[0]
        const afterMarkerCursor = {
          line: rawLine,
          index: ws.restIndex + marker.length,
          col: ws.restCol + marker.length,
          virtualSpaces: 0,
        }
        const innerWs = peekWs(afterMarkerCursor)

        // CommonMark §5.2: an empty list item or an ordered list not starting
        // with `1.` / `1)` cannot interrupt a paragraph.
        if (inParagraph) {
          const isOrdered = marker[0] >= '0' && marker[0] <= '9'
          if (innerWs.isBlank || (isOrdered && marker !== '1.' && marker !== '1)')) {
            break
          }
        }

        const prefixCols = ws.cols + marker.length
        if (innerWs.isBlank) {
          const requiredIndent = prefixCols + 1
          containers.push({ kind: 'list', requiredIndent, emptyFirstLine: true })
          openedNewContainer = true
          inParagraph = false
          lineFinished = true
          break
        }

        if (innerWs.cols >= 5) {
          // CommonMark §5.2 Rule 2: only 1 space belongs to the list marker;
          // remaining >= 4 columns begin an indented code block inside the item.
          const requiredIndent = prefixCols + 1
          containers.push({ kind: 'list', requiredIndent, emptyFirstLine: false })
          openedNewContainer = true
          inParagraph = false
          lineFinished = true
          break
        }

        // CommonMark §5.2 Rule 1: 1–4 spaces/tab expand into list content column.
        const requiredIndent = prefixCols + innerWs.cols
        containers.push({ kind: 'list', requiredIndent, emptyFirstLine: false })
        openedNewContainer = true
        cursor = { line: rawLine, index: innerWs.restIndex, col: innerWs.restCol, virtualSpaces: 0 }
        inParagraph = false
        continue
      }

      break
    }

    if (lineFinished) continue

    const ws = peekWs(cursor)
    if (ws.isBlank) {
      inParagraph = false
      continue
    }

    const effectiveRest = rawLine.slice(ws.restIndex)

    // 5a. ATX heading (`#`..`######` followed by space/tab/EOL).
    if (ATX_HEADING_RE.test(effectiveRest)) {
      inParagraph = false
      continue
    }

    // 5b. Fenced code block opening.
    const codeFence = parseCodeFenceOpen(effectiveRest)
    if (codeFence) {
      activeCodeFence = {
        char: codeFence.char,
        length: codeFence.length,
        containers: cloneContainers(containers),
      }
      inParagraph = false
      continue
    }

    // 5c. CommonMark HTML block opening (Types 1–7).
    // When a Type 7 tag appears right after exiting a container whose paragraph
    // was open (e.g. `> hello\n<span>`), micromark scopes it inside `prevContainers`
    // rather than opening a top-level Type 7 block — so a subsequent top-level `$$`
    // closes it and is real math, while a subsequent `> $$` stays inside raw HTML.
    const isLazyCandidate = canLazyContinue && !openedNewContainer
    const htmlOpen = matchHtmlBlockOpen(effectiveRest, !inParagraph)
    if (htmlOpen) {
      if (!htmlOpen.closedOnSameLine) {
        const htmlContainers = htmlOpen.isType7 && isLazyCandidate ? prevContainers : containers
        activeHtmlBlock = {
          kind: htmlOpen.kind,
          containers: cloneContainers(htmlContainers),
        }
        if (htmlOpen.isType7 && isLazyCandidate) {
          containers = prevContainers
        }
      }
      inParagraph = false
      continue
    }

    // 5d. Candidate display-math opening (`$$` or `$$$` at valid container indent).
    const openDollar = parseLeadingDollarFence(effectiveRest)
    if (!openDollar) {
      if (isLazyCandidate) {
        containers = prevContainers
      }
      inParagraph = true
      continue
    }

    const openIsStandalone = MATH_DELIMITER_BLANK_RE.test(openDollar.afterOpen)
    if (!openIsStandalone && hasUnescapedDollarFence(openDollar.afterOpen, openDollar.fenceLen)) {
      // Single-line `$$...$$` (or inline display expressions on one line): already handled by DSH.
      // `sameLineDollarMathFlow` only trims ASCII space/tab after the closing `$$`; trailing
      // non-ASCII whitespace keeps the line as a paragraph in micromark.
      const trimmedAfter = openDollar.afterOpen.replace(/[ \t]+$/, '')
      inParagraph = !trimmedAfter.endsWith(openDollar.fence)
      continue
    }

    // 6. Scan forward for the matching closing line, aborting immediately if
    // any enclosing blockquote OR list item exits before a closing fence.
    const mathContainers = cloneContainers(containers)
    let closeIndex = -1
    let closeMatch = null
    for (let j = i + 1; j < lines.length; j += 1) {
      const matched = matchContainerStack(lines[j], mathContainers)
      if (matched.matchedCount < mathContainers.length) break

      // If the opening delimiter was glued (potentially non-math prose like `$$500`),
      // abort before crossing a fenced code block.
      if (!openIsStandalone) {
        const probe = peekWs(matched.cursor)
        if (!probe.isBlank && probe.cols <= 3 && parseCodeFenceOpen(lines[j].slice(probe.restIndex))) {
          break
        }
      }

      const candidate = matchClosingDollarLine(lines[j], matched.cursor, openDollar.fenceLen)
      if (candidate) {
        closeIndex = j
        closeMatch = candidate
        break
      }
    }

    if (closeIndex === -1 || !closeMatch) {
      // No matching closing delimiter inside the enclosing container; leave untouched.
      inParagraph = !openIsStandalone
      continue
    }

    // Both opening and closing fences are already standalone with valid ASCII trailing whitespace:
    // leave untouched and skip block.
    if (openIsStandalone && closeMatch.kind === 'standalone' && !closeMatch.hasTrailingNonAsciiWs) {
      i = closeIndex
      inParagraph = false
      continue
    }

    const splitEol = eols[i] || eols[closeIndex] || '\n'
    const continuationPrefix = buildContinuationPrefix(containers, ws.cols)

    if (!openIsStandalone) {
      const openLinePrefix = rawLine.slice(0, ws.restIndex)
      const firstBodyLine = openDollar.afterOpen.replace(/^[ \t]+/, '')
      out[i] = `${openLinePrefix}${openDollar.fence}${splitEol}${continuationPrefix}${firstBodyLine}`
      changed = true
    }

    if (closeMatch.kind === 'glued') {
      out[closeIndex] = `${closeMatch.rawBeforeClose}${splitEol}${continuationPrefix}${closeMatch.closeFence}`
      changed = true
    } else if (closeMatch.hasTrailingNonAsciiWs) {
      out[closeIndex] = `${closeMatch.prefixBeforeClose}${closeMatch.closeFence}`
      changed = true
    }

    i = closeIndex
    inParagraph = false
  }

  if (!changed) return text

  let rebuilt = leadingPrefix
  for (let i = 0; i < out.length; i += 1) {
    rebuilt += out[i] + eols[i]
  }
  return rebuilt
}

function isEntryRetired(entry, abdicatedEntries) {
  if (!entry) return true
  if (entry.abdicated === true) return true
  if (abdicatedEntries && typeof abdicatedEntries.has === 'function' && abdicatedEntries.has(entry)) {
    return true
  }
  return false
}

/**
 * Infer any `MARKDOWN_PREVIEW_KEY` entries that abdicated prior to this plugin
 * subscribing to `onEntryError`, by comparing raw `entries` with the winning
 * live entry reported by `slots.entriesOfSlot`.
 *
 * @param {readonly any[]} entries
 * @param {readonly any[] | undefined} liveWinners
 * @param {WeakSet<object> | Set<object> | undefined} knownAbdicated
 * @returns {Set<any>}
 */
export function collectAbdicatedMarkdownEntries(entries, liveWinners, knownAbdicated) {
  const retired = new Set()
  if (!Array.isArray(entries)) return retired

  for (const entry of entries) {
    if (entry?.options?.key !== MARKDOWN_PREVIEW_KEY) continue
    if (isEntryRetired(entry, knownAbdicated)) retired.add(entry)
  }

  if (Array.isArray(liveWinners)) {
    const winner = liveWinners.find(e => e?.options?.key === MARKDOWN_PREVIEW_KEY)
    for (const entry of entries) {
      if (entry?.options?.key !== MARKDOWN_PREVIEW_KEY) continue
      if (entry === winner) break
      retired.add(entry)
      if (knownAbdicated && typeof knownAbdicated.add === 'function') {
        knownAbdicated.add(entry)
      }
    }
  }

  return retired
}

/**
 * Verify that an underlying `sidebar.right.tab.document` entry can be cleanly
 * wrapped without dropping any entry-specific store, custom inject, declared
 * child slots (`renderSlot`/`renderSlotChain`), or mismatched locale namespace.
 *
 * @param {any} entry
 * @returns {boolean}
 */
export function isCompatibleMarkdownDelegate(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.options?.key !== MARKDOWN_PREVIEW_KEY) return false
  if (typeof entry.component !== 'function') return false
  if (entry.store !== undefined || entry.inject !== undefined || entry.children !== undefined) {
    return false
  }
  if (entry.locale !== undefined && entry.locale !== MARKDOWN_PREVIEW_LOCALE) return false
  return true
}

/**
 * Locate the highest-priority live, compatible builtin-or-lower (`priority >= 0`)
 * Markdown renderer entry across `entries`, excluding `selfComponent`.
 * Used by registration sync to keep the wrapper aligned directly above the
 * best builtin entry even if a lower-priority entry registered first.
 *
 * @param {readonly any[]} entries
 * @param {Function} selfComponent
 * @param {WeakSet<object> | Set<object>} [abdicatedEntries]
 */
export function findBestBuiltinMarkdownDelegate(entries, selfComponent, abdicatedEntries) {
  if (!Array.isArray(entries)) return undefined
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (!entry || entry.component === selfComponent) continue
    if (isEntryRetired(entry, abdicatedEntries)) continue
    if (!isCompatibleMarkdownDelegate(entry)) continue
    if ((entry.options?.priority ?? 0) >= 0) return entry
  }
  return undefined
}

/**
 * Locate the underlying live builtin Markdown renderer entry (`priority >= 0`)
 * to delegate to at render time. Third-party custom viewers registered at
 * negative priorities and abdicated (crashed) entries are never wrapped.
 * - When `selfComponent` is registered in `entries`, returns the next live
 *   compatible builtin-or-lower entry strictly after `selfComponent`.
 * - Before `selfComponent` is registered, returns the first live compatible
 *   entry at builtin-or-lower priority (`priority >= 0`).
 *
 * @param {readonly any[]} entries
 * @param {Function} selfComponent
 * @param {WeakSet<object> | Set<object>} [abdicatedEntries]
 */
export function findMarkdownDelegateEntry(entries, selfComponent, abdicatedEntries) {
  if (!Array.isArray(entries)) return undefined
  const selfIndex = entries.findIndex(
    e => e?.options?.key === MARKDOWN_PREVIEW_KEY && e.component === selfComponent,
  )
  const startIndex = selfIndex !== -1 ? selfIndex + 1 : 0
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i]
    if (isEntryRetired(entry, abdicatedEntries)) continue
    if (!isCompatibleMarkdownDelegate(entry)) continue
    if ((entry.options?.priority ?? 0) >= 0) return entry
  }
  return undefined
}

/**
 * Pick a free fractional priority strictly inside `(lowerBound, targetPriority)`
 * where `lowerBound = Math.max(maxExistingBelowTarget, targetPriority - 1)`:
 * - For builtin `targetPriority = 0` with no competing entries in `(-1, 0)`,
 *   returns `-0.5`, shadowing builtin `0` without colliding with standard `-1`
 *   third-party viewers or overtaking any negative-priority custom viewer.
 * - If another entry already sits inside `(-1, 0)` (e.g. `-0.5`), bisects
 *   strictly toward `targetPriority` (`-0.25`, `-0.125`, ...) so higher-priority
 *   peers always remain ahead.
 * - Returns `undefined` if floating-point bisection cannot find a distinct free
 *   priority (caller skips registration rather than hijacking another plugin).
 *
 * @param {readonly any[]} entries
 * @param {number} [targetPriority]
 * @param {Function} [selfComponent]
 * @param {WeakSet<object> | Set<object>} [abdicatedEntries]
 * @returns {number | undefined}
 */
export function pickShadowPriority(entries, targetPriority = 0, selfComponent = undefined, abdicatedEntries = undefined) {
  const used = new Set()
  let lowerBound = targetPriority - 1
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (entry?.options?.key !== MARKDOWN_PREVIEW_KEY) continue
      if (selfComponent && entry.component === selfComponent) continue
      const prio = entry.options?.priority ?? 0
      used.add(prio)
      if (!isEntryRetired(entry, abdicatedEntries) && prio < targetPriority && prio > lowerBound) {
        lowerBound = prio
      }
    }
  }
  let lo = lowerBound
  for (let guard = 0; guard < 60; guard += 1) {
    const candidate = lo + (targetPriority - lo) / 2
    if (candidate <= lo || candidate >= targetPriority) return undefined
    if (!used.has(candidate)) return candidate
    lo = candidate
  }
  return undefined
}

/**
 * Create the thin React slot wrapper component that normalizes multi-line
 * glued `$$` display-math blocks before delegating to DSH's native `MarkdownBody`.
 *
 * @param {any} React
 * @param {any} slots
 * @param {() => boolean} isFixEnabled
 * @param {WeakSet<object> | Set<object>} [knownAbdicated]
 */
export function createMarkdownMathCompatWrapper(React, slots, isFixEnabled, knownAbdicated = undefined) {
  const { createElement, useMemo, useSyncExternalStore } = React
  const hasVersion = typeof slots?.getVersion === 'function'
  const abdicatedStore = knownAbdicated ?? new WeakSet()
  let lastFallbackEntries = null
  let fallbackVersion = 0

  const getEntries = () => (
    typeof slots?.entries === 'function' ? slots.entries(DOCUMENT_PREVIEW_SLOT_NAME) : []
  )

  const subscribeEntries = (onChange) => {
    const notify = () => {
      if (!hasVersion) fallbackVersion += 1
      onChange()
    }
    const unsubSlot = typeof slots?.subscribe === 'function'
      ? slots.subscribe(DOCUMENT_PREVIEW_SLOT_NAME, notify)
      : undefined
    const unsubError = typeof slots?.onEntryError === 'function'
      ? slots.onEntryError((key, registration, _error, info) => {
        if (key !== DOCUMENT_PREVIEW_SLOT_NAME || !info?.abdicated || !registration) return
        if (typeof abdicatedStore.add === 'function') abdicatedStore.add(registration)
        notify()
      })
      : undefined
    return () => {
      if (typeof unsubError === 'function') unsubError()
      if (typeof unsubSlot === 'function') unsubSlot()
    }
  }

  // Match DSH's own `SlotOutlet`: use `slots.getVersion()` as the `uSES` snapshot
  // because `SlotCore.reportEntryError(..., { abdicate: true })` bumps `version`
  // without replacing the `entries()` array reference.
  const getSnapshot = () => {
    if (hasVersion) return slots.getVersion(DOCUMENT_PREVIEW_SLOT_NAME)
    const current = getEntries()
    if (current !== lastFallbackEntries) {
      lastFallbackEntries = current
      fallbackVersion += 1
    }
    return fallbackVersion
  }

  function MarkdownMathCompatWrapper(props) {
    if (typeof useSyncExternalStore === 'function') {
      useSyncExternalStore(subscribeEntries, getSnapshot, getSnapshot)
    }
    const entries = getEntries()

    const liveWinners = typeof slots?.entriesOfSlot === 'function'
      ? slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)
      : undefined
    const retired = collectAbdicatedMarkdownEntries(entries, liveWinners, abdicatedStore)
    const delegate = findMarkdownDelegateEntry(entries, MarkdownMathCompatWrapper, retired)
    const content = props?.content
    const rawText = content?.kind === 'text' ? content.text : undefined
    // Gate normalization on `content.eof === true`: while `!content.eof`, DSH's
    // `MarkdownBody` renders in streaming mode (`parseGfm`, math disabled) and relies
    // on monotonic text prefixes for `IncrementalMarkdownParser` caching.
    const shouldNormalize = isFixEnabled()
      && content?.eof === true
      && typeof rawText === 'string'

    const normalizedContent = useMemo(() => {
      if (!shouldNormalize) return content
      const nextText = normalizeMarkdownDisplayMath(rawText)
      if (nextText === rawText) return content
      return { ...content, text: nextText }
    }, [content, rawText, shouldNormalize])

    if (!delegate) return null
    const nextProps = normalizedContent === content ? props : { ...props, content: normalizedContent }
    return createElement(delegate.component, nextProps)
  }

  MarkdownMathCompatWrapper.displayName = 'ChatRenderOptMarkdownMathCompatWrapper'
  return MarkdownMathCompatWrapper
}
