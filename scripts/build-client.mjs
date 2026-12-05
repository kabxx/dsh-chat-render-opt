/**
 * Zero-dependency client bundle generator for `@kabxx/dsh-chat-render-opt`.
 * Emits a DSH `window.__ModuleLoader__.load(...)` browser module at `dist/client.js`
 * using a lexical JS scanner (comment/string/template-literal/regexp/delimiter-stack
 * aware) with isolated per-module closures and strict rejection of unsupported syntax.
 */

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGE_NAME } from '../src/config.js'

const CLIENT_MODULES = [
  { id: './config.js', file: 'src/config.js' },
  { id: './styles.js', file: 'src/styles.js' },
  { id: './markdown-math.js', file: 'src/markdown-math.js' },
  { id: './client-entry.js', file: 'src/client-entry.js' },
]

const REGEX_BEFORE_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'new', 'of', 'await', 'yield', 'do', 'else',
])

const CONTROL_PAREN_KEYWORDS = new Set([
  'if', 'while', 'for', 'with',
])

const BLOCK_HEADER_PAREN_KEYWORDS = new Set([
  'switch', 'catch',
])

const NON_LABEL_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'new', 'of', 'await', 'yield', 'do', 'else',
  'if', 'while', 'for', 'with', 'switch', 'catch', 'try', 'finally',
  'function', 'class', 'const', 'let', 'var', 'import', 'export', 'break', 'continue',
])

const REGEX_BEFORE_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>',
])

const CONTINUATION_AFTER_NEWLINE_KEYWORDS = new Set([
  'in', 'instanceof',
])

const CONTINUATION_BEFORE_NEWLINE_OPS = new Set([
  '=', ',', '?', ':', '+', '-', '*', '/', '%', '&', '|', '^', '<', '>', '!', '~', '.',
  '&&', '||', '??', '?.', '=>', '==', '!=', '===', '!==', '<=', '>=', '**', '<<', '>>', '>>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '&&=', '||=', '??=', '**=', '<<=', '>>=', '...',
])

const THREE_CHAR_OPS = new Set([
  '===', '!==', '>>>', '&&=', '||=', '??=', '**=', '<<=', '>>=', '...',
])

const TWO_CHAR_OPS = new Set([
  '++', '--', '=>', '&&', '||', '??', '==', '!=', '<=', '>=', '**', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
])

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9'
}

function skipHorizontalWs(src, index) {
  let i = index
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1
  return i
}

function skipWsAndComments(src, index) {
  let i = index
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end === -1) throw new SyntaxError('Unterminated block comment')
      i = end + 2
      continue
    }
    break
  }
  return i
}

function readIdent(src, index) {
  if (index >= src.length || !isIdentStart(src[index])) return null
  let end = index + 1
  while (end < src.length && isIdentPart(src[end])) end += 1
  return { name: src.slice(index, end), end }
}

function readStringLiteral(src, index) {
  const quote = src[index]
  if (quote !== '\'' && quote !== '"') return null
  let i = index + 1
  let value = ''
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      if (i + 1 >= src.length) throw new SyntaxError('Unterminated escape in string literal')
      value += src[i + 1]
      i += 2
      continue
    }
    if (ch === quote) {
      return { value, end: i + 1 }
    }
    if (ch === '\n' || ch === '\r') {
      throw new SyntaxError('Unterminated string literal')
    }
    value += ch
    i += 1
  }
  throw new SyntaxError('Unterminated string literal')
}

function readRegexLiteral(src, index, filename) {
  let i = index + 1
  let inClass = false
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === '\\') {
      if (i + 1 >= n || src[i + 1] === '\n' || src[i + 1] === '\r') {
        throw new SyntaxError(`${filename}: unterminated escape in regular expression literal`)
      }
      i += 2
      continue
    }
    if (ch === '\n' || ch === '\r') {
      throw new SyntaxError(`${filename}: unterminated regular expression literal`)
    }
    if (ch === '[') {
      inClass = true
      i += 1
      continue
    }
    if (ch === ']' && inClass) {
      inClass = false
      i += 1
      continue
    }
    if (ch === '/' && !inClass) {
      i += 1
      while (i < n && isIdentPart(src[i])) i += 1
      return { end: i }
    }
    i += 1
  }
  throw new SyntaxError(`${filename}: unterminated regular expression literal`)
}

function scanTemplateChunk(src, startAfterMarker, filename) {
  let i = startAfterMarker
  const n = src.length
  while (i < n) {
    if (src[i] === '\\') {
      if (i + 1 >= n) throw new SyntaxError(`${filename}: unterminated escape in template literal`)
      i += 2
      continue
    }
    if (src[i] === '`') {
      return { end: i + 1, opensExpr: false }
    }
    if (src[i] === '$' && src[i + 1] === '{') {
      return { end: i + 2, opensExpr: true }
    }
    i += 1
  }
  throw new SyntaxError(`${filename}: unterminated template literal`)
}

function readOperator(src, index) {
  const three = src.slice(index, index + 3)
  if (THREE_CHAR_OPS.has(three)) return three
  const two = src.slice(index, index + 2)
  if (two === '?.' && !isDigit(src[index + 2] ?? '')) return two
  if (TWO_CHAR_OPS.has(two)) return two
  return src[index]
}

function isContinuationAtNewlineStart(src, next, nextCh, nextIdent, regexAllowed) {
  if (
    nextCh === ',' || nextCh === '.' || nextCh === '?' || nextCh === ':'
    || nextCh === '(' || nextCh === '[' || nextCh === '`'
    || nextCh === '*' || nextCh === '%' || nextCh === '&' || nextCh === '|'
    || nextCh === '^' || nextCh === '<' || nextCh === '>' || nextCh === '='
  ) {
    return true
  }
  if (nextCh === '/' && !regexAllowed) return true
  if (nextCh === '+' && src[next + 1] !== '+') return true
  if (nextCh === '-' && src[next + 1] !== '-') return true
  if (nextCh === '!' && src[next + 1] === '=') return true
  if (nextIdent !== null && CONTINUATION_AFTER_NEWLINE_KEYWORDS.has(nextIdent.name)) return true
  return false
}

/**
 * Shared lexical context tracker for delimiter balance, statement start, and
 * `/` (RegExp literal vs. division) disambiguation after `)` and `}`.
 */
function createLexContext(filename) {
  /** @type {Array<'control' | 'block-header' | 'expr'>} */
  const parenStack = []
  /** @type {Array<'template' | 'block' | 'expr'>} */
  const braceStack = []
  let bracketDepth = 0
  let atStatementStart = true
  let regexAllowed = true
  let lastToken = ''
  let prevToken = ''
  let lastTokenWasProp = false
  let afterStatementAsync = false
  let labelIdentAtStart = false
  /** @type {{ kind: 'decl' | 'expr', parenDepth: number, bracketDepth: number, braceDepth: number } | null} */
  let pendingFuncOrClass = null
  /** @type {{ parenDepth: number, bracketDepth: number, braceDepth: number, ternaryDepth: number } | null} */
  let switchColonDepth = null

  function matchesCurrentDepth(marker) {
    return marker !== null
      && marker.parenDepth === parenStack.length
      && marker.bracketDepth === bracketDepth
      && marker.braceDepth === braceStack.length
  }

  return {
    get braceDepth() { return braceStack.length },
    get atStatementStart() { return atStatementStart },
    set atStatementStart(value) { atStatementStart = value },
    get regexAllowed() { return regexAllowed },
    set regexAllowed(value) { regexAllowed = value },
    get lastToken() { return lastToken },
    atTop() {
      return parenStack.length === 0 && bracketDepth === 0 && braceStack.length === 0
    },
    assertBalanced() {
      if (braceStack.length !== 0 || parenStack.length !== 0 || bracketDepth !== 0) {
        throw new SyntaxError(`${filename}: unbalanced delimiters or template literal`)
      }
    },
    onLiteral() {
      prevToken = lastToken
      lastToken = 'lit'
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = false
      regexAllowed = false
    },
    onTemplateExprStart() {
      braceStack.push('template')
      prevToken = lastToken
      lastToken = '${'
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = false
      regexAllowed = true
    },
    onOpenParen() {
      const isControl = !lastTokenWasProp && (
        CONTROL_PAREN_KEYWORDS.has(lastToken)
        || (lastToken === 'await' && prevToken === 'for')
      )
      const isBlockHeader = !lastTokenWasProp && BLOCK_HEADER_PAREN_KEYWORDS.has(lastToken)
      parenStack.push(isControl ? 'control' : (isBlockHeader ? 'block-header' : 'expr'))
      prevToken = lastToken
      lastToken = '('
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = false
      regexAllowed = true
    },
    onCloseParen() {
      if (parenStack.length === 0) {
        throw new SyntaxError(`${filename}: unexpected ")"`)
      }
      const kind = parenStack.pop()
      prevToken = lastToken
      lastToken = kind === 'control' ? 'control)' : (kind === 'block-header' ? 'block-header)' : ')')
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = false
      regexAllowed = kind === 'control'
    },
    onOpenBracket() {
      bracketDepth += 1
      prevToken = lastToken
      lastToken = '['
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = false
      regexAllowed = true
    },
    onCloseBracket() {
      if (bracketDepth === 0) {
        throw new SyntaxError(`${filename}: unexpected "]"`)
      }
      bracketDepth -= 1
      prevToken = lastToken
      lastToken = ']'
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = false
      regexAllowed = false
    },
    onOpenBrace() {
      /** @type {'block' | 'expr'} */
      let kind = 'expr'
      if (matchesCurrentDepth(pendingFuncOrClass)) {
        kind = pendingFuncOrClass.kind === 'decl' ? 'block' : 'expr'
        pendingFuncOrClass = null
      } else if (
        lastToken === '=>'
        || lastToken === 'control)'
        || lastToken === 'block-header)'
        || lastToken === 'else'
        || lastToken === 'do'
        || lastToken === 'try'
        || lastToken === 'finally'
        || lastToken === 'statement:'
        || atStatementStart
        || (lastToken === ')' && braceStack.length > 0)
      ) {
        kind = 'block'
      }
      braceStack.push(kind)
      prevToken = lastToken
      lastToken = '{'
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = kind === 'block'
      regexAllowed = true
    },
    onCloseBrace() {
      if (braceStack.length === 0) {
        throw new SyntaxError(`${filename}: unexpected "}"`)
      }
      const kind = braceStack.pop()
      if (kind === 'template') return true
      prevToken = lastToken
      lastToken = kind === 'block' ? 'block}' : 'expr}'
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = kind === 'block' && parenStack.length === 0 && bracketDepth === 0
      regexAllowed = kind === 'block'
      return false
    },
    onSemicolon() {
      if (matchesCurrentDepth(pendingFuncOrClass)) pendingFuncOrClass = null
      if (matchesCurrentDepth(switchColonDepth)) switchColonDepth = null
      prevToken = lastToken
      lastToken = ';'
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = parenStack.length === 0 && bracketDepth === 0
      regexAllowed = true
    },
    onNewline() {
      afterStatementAsync = false
      if (parenStack.length === 0 && bracketDepth === 0 && !CONTINUATION_BEFORE_NEWLINE_OPS.has(lastToken)) {
        atStatementStart = braceStack.length === 0 || braceStack[braceStack.length - 1] === 'block'
      }
    },
    onIdent(name) {
      const wasProp = lastToken === '.' || lastToken === '?.'
      const wasStmtStart = atStatementStart
      const wasStmtAsync = afterStatementAsync
      if (!wasProp && (name === 'function' || name === 'class')) {
        pendingFuncOrClass = {
          kind: (wasStmtStart || wasStmtAsync) ? 'decl' : 'expr',
          parenDepth: parenStack.length,
          bracketDepth,
          braceDepth: braceStack.length,
        }
      }
      if (!wasProp && (name === 'case' || name === 'default')) {
        switchColonDepth = {
          parenDepth: parenStack.length,
          bracketDepth,
          braceDepth: braceStack.length,
          ternaryDepth: 0,
        }
      }
      afterStatementAsync = !wasProp && wasStmtStart && name === 'async'
      labelIdentAtStart = !wasProp && wasStmtStart && !NON_LABEL_KEYWORDS.has(name)
      prevToken = lastToken
      lastToken = name
      lastTokenWasProp = wasProp
      atStatementStart = false
      regexAllowed = !wasProp && REGEX_BEFORE_KEYWORDS.has(name)
    },
    onPunct(rawTok) {
      let tok = rawTok
      if (tok === '?' && matchesCurrentDepth(switchColonDepth)) {
        switchColonDepth.ternaryDepth += 1
      } else if (tok === ':') {
        if (matchesCurrentDepth(switchColonDepth)) {
          if (switchColonDepth.ternaryDepth > 0) {
            switchColonDepth.ternaryDepth -= 1
          } else {
            switchColonDepth = null
            tok = 'statement:'
          }
        } else if (labelIdentAtStart) {
          tok = 'statement:'
        }
      }
      prevToken = lastToken
      lastToken = tok
      lastTokenWasProp = false
      afterStatementAsync = false
      labelIdentAtStart = false
      atStatementStart = tok === 'statement:'
      regexAllowed = tok === 'statement:' || (
        tok !== '++' && tok !== '--' && tok !== '?.' && tok !== '.'
        && (tok.length > 1 || REGEX_BEFORE_PUNCT.has(tok))
      )
    },
  }
}

function parseImportBindings(src, openBracePos, filename) {
  const bindings = []
  let i = skipWsAndComments(src, openBracePos + 1)
  while (i < src.length) {
    if (src[i] === '}') {
      return { bindings, closeBrace: i }
    }
    const imported = readIdent(src, i)
    if (!imported) {
      throw new SyntaxError(`${filename}: expected identifier in import specifier list`)
    }
    i = skipWsAndComments(src, imported.end)
    let localName = imported.name
    const maybeAs = readIdent(src, i)
    if (maybeAs?.name === 'as') {
      i = skipWsAndComments(src, maybeAs.end)
      const local = readIdent(src, i)
      if (!local) {
        throw new SyntaxError(`${filename}: expected alias identifier after "as" in import`)
      }
      localName = local.name
      i = skipWsAndComments(src, local.end)
    }
    bindings.push(localName === imported.name ? imported.name : `${imported.name}: ${localName}`)
    if (src[i] === ',') {
      i = skipWsAndComments(src, i + 1)
      continue
    }
    if (src[i] === '}') {
      return { bindings, closeBrace: i }
    }
    throw new SyntaxError(`${filename}: expected "," or "}" in import specifier list`)
  }
  throw new SyntaxError(`${filename}: unterminated import specifier list`)
}

/**
 * Collect every top-level binding name declared by `export const|let|var ...`.
 * Supports multi-declarator lists (`export const a = 1, b = 2`) and fails loudly
 * on unsupported destructuring (`export const { a } = obj`).
 */
function collectVarDeclarationExports(src, startAfterKind, filename) {
  const names = []
  const n = src.length
  const lex = createLexContext(filename)
  lex.atStatementStart = false
  let i = skipWsAndComments(src, startAfterKind)

  function readDeclaratorName() {
    if (src[i] === '{' || src[i] === '[') {
      throw new SyntaxError(`${filename}: destructuring export declarations are not supported`)
    }
    const ident = readIdent(src, i)
    if (!ident) {
      throw new SyntaxError(`${filename}: expected identifier in exported variable declaration`)
    }
    names.push(ident.name)
    lex.onIdent(ident.name)
    i = ident.end
  }

  readDeclaratorName()

  while (i < n) {
    const ch = src[i]

    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end === -1) throw new SyntaxError(`${filename}: unterminated block comment`)
      i = end + 2
      continue
    }
    if (ch === '\'' || ch === '"') {
      i = readStringLiteral(src, i).end
      lex.onLiteral()
      continue
    }
    if (ch === '`') {
      const chunk = scanTemplateChunk(src, i + 1, filename)
      i = chunk.end
      if (chunk.opensExpr) lex.onTemplateExprStart()
      else lex.onLiteral()
      continue
    }
    if (ch === '/' && lex.regexAllowed) {
      i = readRegexLiteral(src, i, filename).end
      lex.onLiteral()
      continue
    }

    if (ch === '(') { lex.onOpenParen(); i += 1; continue }
    if (ch === ')') { lex.onCloseParen(); i += 1; continue }
    if (ch === '[') { lex.onOpenBracket(); i += 1; continue }
    if (ch === ']') { lex.onCloseBracket(); i += 1; continue }
    if (ch === '{') { lex.onOpenBrace(); i += 1; continue }
    if (ch === '}') {
      const resumedTemplate = lex.onCloseBrace()
      i += 1
      if (resumedTemplate) {
        const chunk = scanTemplateChunk(src, i, filename)
        i = chunk.end
        if (chunk.opensExpr) lex.onTemplateExprStart()
        else lex.onLiteral()
      }
      continue
    }

    const atTop = lex.atTop()
    if (atTop && ch === ';') break
    if (atTop && ch === ',') {
      i = skipWsAndComments(src, i + 1)
      readDeclaratorName()
      continue
    }
    if (atTop && ch === '\n') {
      const next = skipWsAndComments(src, i + 1)
      if (next >= n) break
      const nextCh = src[next]
      const continuesPrev = CONTINUATION_BEFORE_NEWLINE_OPS.has(lex.lastToken)
      const nextIdent = readIdent(src, next)
      const continuesNext = isContinuationAtNewlineStart(src, next, nextCh, nextIdent, lex.regexAllowed)
      if (!continuesPrev && !continuesNext) break
      i += 1
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (ch === '\n') lex.onNewline()
      i += 1
      continue
    }
    if (ch === ';') {
      lex.onSemicolon()
      i += 1
      continue
    }

    if (isIdentStart(ch)) {
      const ident = readIdent(src, i)
      i = ident.end
      lex.onIdent(ident.name)
      continue
    }
    if (isDigit(ch)) {
      while (i < n && (isIdentPart(src[i]) || src[i] === '.')) i += 1
      lex.onLiteral()
      continue
    }

    const op = readOperator(src, i)
    i += op.length
    lex.onPunct(op)
  }

  return names
}

/**
 * Lexically transform an ESM source file into an isolated closure body + export
 * name list. Only top-level named imports from `allowedImports` and top-level
 * `export const|let|var|function|async function|class` declarations are accepted;
 * any other top-level import/export form fails loudly at build time.
 *
 * @param {string} source
 * @param {string} filename
 * @param {ReadonlySet<string>} allowedImports
 * @returns {{ code: string, exports: string[] }}
 */
export function transformModuleSource(source, filename, allowedImports) {
  const out = []
  const exportsList = []
  const n = source.length
  const lex = createLexContext(filename)
  let i = 0

  while (i < n) {
    const ch = source[i]

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      const start = i
      i += 2
      while (i < n && source[i] !== '\n') i += 1
      out.push(source.slice(start, i))
      continue
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end === -1) throw new SyntaxError(`${filename}: unterminated block comment`)
      out.push(source.slice(i, end + 2))
      i = end + 2
      continue
    }

    // Single/double-quoted string literal
    if (ch === '\'' || ch === '"') {
      const start = i
      const lit = readStringLiteral(source, i)
      out.push(source.slice(start, lit.end))
      i = lit.end
      lex.onLiteral()
      continue
    }

    // Template literal
    if (ch === '`') {
      const start = i
      const chunk = scanTemplateChunk(source, i + 1, filename)
      i = chunk.end
      out.push(source.slice(start, i))
      if (chunk.opensExpr) lex.onTemplateExprStart()
      else lex.onLiteral()
      continue
    }

    // RegExp literal
    if (ch === '/' && lex.regexAllowed) {
      const start = i
      const lit = readRegexLiteral(source, i, filename)
      out.push(source.slice(start, lit.end))
      i = lit.end
      lex.onLiteral()
      continue
    }

    // Delimiters (with immediate underflow checks and template `${ ... }` resumption)
    if (ch === '(') { lex.onOpenParen(); out.push(ch); i += 1; continue }
    if (ch === ')') { lex.onCloseParen(); out.push(ch); i += 1; continue }
    if (ch === '[') { lex.onOpenBracket(); out.push(ch); i += 1; continue }
    if (ch === ']') { lex.onCloseBracket(); out.push(ch); i += 1; continue }
    if (ch === '{') { lex.onOpenBrace(); out.push(ch); i += 1; continue }
    if (ch === '}') {
      const start = i
      const resumedTemplate = lex.onCloseBrace()
      i += 1
      if (resumedTemplate) {
        const chunk = scanTemplateChunk(source, i, filename)
        i = chunk.end
        out.push(source.slice(start, i))
        if (chunk.opensExpr) lex.onTemplateExprStart()
        else lex.onLiteral()
      } else {
        out.push(ch)
      }
      continue
    }

    // Whitespace & semicolons
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      out.push(ch)
      if (ch === '\n') lex.onNewline()
      i += 1
      continue
    }
    if (ch === ';') {
      out.push(ch)
      lex.onSemicolon()
      i += 1
      continue
    }

    // Identifiers (including top-level `import` / `export` statements)
    if (isIdentStart(ch)) {
      const kw = readIdent(source, i)
      if (lex.atTop() && lex.atStatementStart) {
        if (kw.name === 'import') {
          const afterKw = skipWsAndComments(source, kw.end)
          // Skip dynamic `import(...)` or `import.meta`
          if (source[afterKw] !== '(' && source[afterKw] !== '.') {
            if (source[afterKw] !== '{') {
              throw new SyntaxError(`${filename}: unsupported import syntax (only named imports from local modules are supported)`)
            }
            const { bindings, closeBrace } = parseImportBindings(source, afterKw, filename)
            const fromPos = skipWsAndComments(source, closeBrace + 1)
            const fromKw = readIdent(source, fromPos)
            if (fromKw?.name !== 'from') {
              throw new SyntaxError(`${filename}: expected "from" in import statement`)
            }
            const specPos = skipWsAndComments(source, fromKw.end)
            const specLit = readStringLiteral(source, specPos)
            if (!specLit) throw new SyntaxError(`${filename}: expected module specifier string in import statement`)
            if (!allowedImports.has(specLit.value)) {
              throw new SyntaxError(`${filename}: disallowed or unknown client import "${specLit.value}"`)
            }
            // Consume only trailing horizontal whitespace and optional semicolon,
            // preserving subsequent newlines and comments verbatim.
            let stmtEnd = skipHorizontalWs(source, specLit.end)
            if (source[stmtEnd] === ';') stmtEnd += 1
            out.push(`const { ${bindings.join(', ')} } = __modules[${JSON.stringify(specLit.value)}];`)
            i = stmtEnd
            lex.onSemicolon()
            continue
          }
        }

        if (kw.name === 'export') {
          const declPos = skipWsAndComments(source, kw.end)
          const declKw = readIdent(source, declPos)
          if (!declKw) {
            throw new SyntaxError(`${filename}: unsupported export syntax (only direct named declarations are supported)`)
          }
          let kind = declKw.name
          let afterKind = declKw.end
          if (kind === 'async') {
            const nextPos = skipWsAndComments(source, afterKind)
            const nextKw = readIdent(source, nextPos)
            if (nextKw?.name !== 'function') {
              throw new SyntaxError(`${filename}: unsupported "export async ${nextKw?.name ?? ''}" syntax`)
            }
            kind = 'async function'
            afterKind = nextKw.end
          }
          if (kind === 'const' || kind === 'let' || kind === 'var') {
            exportsList.push(...collectVarDeclarationExports(source, afterKind, filename))
          } else if (kind === 'function' || kind === 'async function' || kind === 'class') {
            const namePos = skipWsAndComments(source, afterKind)
            const ident = readIdent(source, namePos)
            if (!ident) {
              throw new SyntaxError(`${filename}: expected identifier after "export ${kind}"`)
            }
            exportsList.push(ident.name)
          } else {
            throw new SyntaxError(`${filename}: unsupported export form "export ${kind}"`)
          }
          // Strip only `export` + trailing whitespace; emit the declaration verbatim
          // while preserving statement-start state so `function`/`class` stay declarations.
          i = declPos
          lex.atStatementStart = true
          lex.regexAllowed = false
          continue
        }
      }

      out.push(source.slice(i, kw.end))
      i = kw.end
      lex.onIdent(kw.name)
      continue
    }

    // Numeric literals
    if (isDigit(ch)) {
      const start = i
      while (i < n && (isIdentPart(source[i]) || source[i] === '.')) i += 1
      out.push(source.slice(start, i))
      lex.onLiteral()
      continue
    }

    // Punctuation & multi-character operators
    const op = readOperator(source, i)
    out.push(op)
    i += op.length
    lex.onPunct(op)
  }

  lex.assertBalanced()
  return { code: out.join('').trim(), exports: exportsList }
}

function indent(text, spaces) {
  const pad = ' '.repeat(spaces)
  return text.split('\n').map(line => (line ? `${pad}${line}` : line)).join('\n')
}

/**
 * Assemble the complete browser bundle text from `src/*` without writing disk.
 * @param {string} [rootDir]
 * @returns {string}
 */
export function buildClientBundle(rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const seenIds = new Set()
  const moduleBlocks = []

  for (const mod of CLIENT_MODULES) {
    const absPath = resolve(rootDir, mod.file)
    const source = readFileSync(absPath, 'utf8')
    const { code, exports: exportNames } = transformModuleSource(source, mod.file, seenIds)
    const exportObj = exportNames.join(', ')
    moduleBlocks.push(
`    __modules[${JSON.stringify(mod.id)}] = (() => {
${indent(code, 6)}
      return { ${exportObj} }
    })()`
    )
    seenIds.add(mod.id)
  }

  return `// Generated by scripts/build-client.mjs — do not edit directly.
window.__ModuleLoader__.load({
  id: ${JSON.stringify(PACKAGE_NAME)},
  factory(require) {
    'use strict'
    const __modules = Object.create(null)

${moduleBlocks.join('\n\n')}

    let __react
    if (typeof require === 'function') {
      try {
        __react = require('react')
      } catch {
        __react = undefined
      }
    }

    return {
      name: 'chat-render-opt',
      apply(ctx) {
        return __modules['./client-entry.js'].apply(ctx, { React: __react })
      },
    }
  },
})
`
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false
  const selfPath = fileURLToPath(import.meta.url)
  const argvPath = resolve(process.argv[1])
  try {
    return realpathSync(argvPath) === realpathSync(selfPath)
  } catch {
    return argvPath === selfPath
  }
}

if (isExecutedDirectly()) {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const out = buildClientBundle(rootDir)
  const distDir = resolve(rootDir, 'dist')
  mkdirSync(distDir, { recursive: true })
  const outFile = resolve(distDir, 'client.js')
  writeFileSync(outFile, out, 'utf8')
  console.log(`Built ${outFile} (${Buffer.byteLength(out, 'utf8')} bytes)`)
}
