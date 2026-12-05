import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

import {
  BOOT_GLOBAL_NAME,
  CONFIG_API_ROUTE,
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS_NS,
  PACKAGE_NAME,
  isPlainObject,
  normalizeConfig,
} from '../src/config.js'
import { buildRenderOptCss } from '../src/styles.js'
import {
  DOCUMENT_PREVIEW_SLOT_NAME,
  MARKDOWN_PREVIEW_KEY,
  MARKDOWN_PREVIEW_LOCALE,
  createMarkdownMathCompatWrapper,
  findMarkdownDelegateEntry,
  isCompatibleMarkdownDelegate,
  normalizeMarkdownDisplayMath,
  pickShadowPriority,
} from '../src/markdown-math.js'
import {
  CONFIG_API_PATH,
  Config,
  apply as applyHost,
  applyBootConfigInjection,
  readLiveConfig,
  resolveEsmEntryFromPackageJson,
  resolveSettingsNamespace,
} from '../src/index.js'
import { buildClientBundle, transformModuleSource } from '../scripts/build-client.mjs'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function isDshPackageDir(dir) {
  const pkgFile = join(dir, 'package.json')
  if (!existsSync(pkgFile)) return false
  try {
    return JSON.parse(readFileSync(pkgFile, 'utf8'))?.name === '@deepseek-ai/dsh'
  } catch {
    return false
  }
}

function discoverDshInstallDir(env = process.env) {
  if (env.DSH_INSTALL_DIR) {
    return env.DSH_INSTALL_DIR
  }
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    for (const binName of ['dsh', 'dsh.cmd']) {
      const candidate = join(dir, binName)
      if (!existsSync(candidate)) continue
      try {
        let cur = dirname(realpathSync(candidate))
        for (let depth = 0; depth < 6; depth += 1) {
          if (isDshPackageDir(cur)) return cur
          // Support Windows npm global shims (`<prefix>\dsh.cmd` -> `<prefix>\node_modules\@deepseek-ai\dsh`)
          // and Unix non-symlink shims (`<prefix>/bin/dsh` -> `<prefix>/lib/node_modules/@deepseek-ai/dsh`).
          for (const nested of [
            join(cur, 'node_modules', '@deepseek-ai', 'dsh'),
            join(cur, 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
          ]) {
            if (isDshPackageDir(nested)) return nested
          }
          const parent = dirname(cur)
          if (parent === cur) break
          cur = parent
        }
      } catch {
        // Ignore unreadable PATH candidates.
      }
    }
  }
  return undefined
}

test('package metadata, peerDependencies, client flags, and locale metadata match conventions', () => {
  const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@kabxx/dsh-chat-render-opt')
  assert.equal(PACKAGE_NAME, pkg.name)
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.publishConfig?.access, 'public')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/schemastery'], '>=3.0.0')
  assert.equal(pkg.peerDependenciesMeta?.['@deepseek-ai/schemastery']?.optional, true)
  // Must NOT drag dsh-client-ui-chat or this ~50 KB client bundle into stage-1 prefetch.
  assert.equal(pkg.dsh?.client?.inject, undefined)
  assert.equal(pkg.dsh?.client?.immediately, undefined)
  assert.ok(pkg.files.includes('README.md'))
  assert.equal(pkg.files.includes('README.en.md'), false)
  assert.equal(pkg.scripts['pack:local'], 'npm pack --pack-destination dist')

  const zh = JSON.parse(readFileSync(resolve(rootDir, 'locale/zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(resolve(rootDir, 'locale/en.json'), 'utf8'))
  assert.equal(zh.meta.title, 'dsh-chat-render-opt')
  assert.equal(en.meta.title, 'dsh-chat-render-opt')
  assert.equal(zh.meta.detail, undefined)
  assert.equal(en.meta.detail, undefined)
  assert.ok(existsSync(resolve(rootDir, 'README.md')))
})

test('normalizeConfig applies safe defaults and clamps invalid or out-of-range inputs', () => {
  assert.equal(DEFAULT_CONFIG.mode, 'block-only')
  assert.equal(DEFAULT_CONFIG.hideKatexMathml, false)
  assert.equal(DEFAULT_CONFIG.fixMarkdownDisplayMath, true)
  assert.equal(DEFAULT_SETTINGS_NS, 'chat-render-opt')
  assert.equal('optimizeBtwThreads' in DEFAULT_CONFIG, false)
  assert.equal('btwTurnIntrinsicHeightPx' in DEFAULT_CONFIG, false)

  assert.deepEqual(normalizeConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig(null), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig('invalid'), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig([]), DEFAULT_CONFIG)
  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject(null), false)
  assert.equal(isPlainObject([]), false)

  assert.deepEqual(normalizeConfig({
    enabled: false,
    mode: 'balanced',
    responseIntrinsicHeightPx: 1200,
    blockIntrinsicHeightPx: 72,
    hideKatexMathml: true,
    fixMarkdownDisplayMath: false,
    optimizeBtwThreads: true, // unknown legacy field ignored
  }), {
    enabled: false,
    mode: 'balanced',
    responseIntrinsicHeightPx: 1200,
    blockIntrinsicHeightPx: 72,
    hideKatexMathml: true,
    fixMarkdownDisplayMath: false,
  })

  assert.deepEqual(normalizeConfig({
    enabled: 'yes',
    mode: 'aggressive',
    responseIntrinsicHeightPx: 50,
    blockIntrinsicHeightPx: 99999,
    hideKatexMathml: 1,
    fixMarkdownDisplayMath: 'nope',
  }), DEFAULT_CONFIG)
})

test('buildRenderOptCss respects enabled, mode, @supports gate, scoped MathML, and removes BTW coupling', () => {
  assert.equal(buildRenderOptCss({ enabled: false }), '')

  const defaultCss = buildRenderOptCss(DEFAULT_CONFIG)
  assert.match(defaultCss, /^@supports \(content-visibility: auto\) and \(overflow-clip-margin: 1px\) \{/)
  assert.match(defaultCss, /contain-intrinsic-size: auto 56px;/)
  assert.match(defaultCss, /overflow-clip-margin: 2em;/)
  assert.match(defaultCss, /overflow-clip-margin: 3em;/)
  // Default mode is block-only (no outer response 800px rule) and hideKatexMathml is false.
  assert.doesNotMatch(defaultCss, /contain-intrinsic-size: auto 800px;/)
  assert.doesNotMatch(defaultCss, /katex-mathml/)
  // Zero coupling to @kabxx/dsh-btw.
  assert.doesNotMatch(defaultCss, /dsh-btw/)
  // No redundant span.katex-display or dead `> div[class] > .katex-display` selectors.
  assert.doesNotMatch(defaultCss, /span\.katex-display/)
  assert.doesNotMatch(defaultCss, /> div\[class\] > \.katex-display/)

  const balancedWithMathml = buildRenderOptCss({
    mode: 'balanced',
    responseIntrinsicHeightPx: 900,
    blockIntrinsicHeightPx: 64,
    hideKatexMathml: true,
  })
  assert.match(balancedWithMathml, /contain-intrinsic-size: auto 64px;/)
  assert.match(balancedWithMathml, /contain-intrinsic-size: auto 900px;/)
  // Opt-in MathML pruning must be scoped strictly to settled chat markdown without !important.
  assert.match(balancedWithMathml, /\[data-chat-flow\] \[data-text-interaction-source\] \.katex \.katex-mathml \{\n  display: none;\n\}/)
  assert.doesNotMatch(balancedWithMathml, /!important/)
})

test('buildRenderOptCss guards copyKatexAsTex, JsonBlock, blockquote, wide tables, sticky code, custom fences, math fences in balanced mode, and compact reasoning', () => {
  const css = buildRenderOptCss({ mode: 'balanced' })

  // Must NEVER target a bare unclassed `div` as a rule subject (breaks copyKatexAsTex temporary container).
  assert.doesNotMatch(css, /(?:>|:is\([^)]*)\s*div\s*[,{)]/)

  // Must NOT apply containment to blockquote (breaks vertical margin collapsing).
  assert.doesNotMatch(css, /\bblockquote\b/)

  // Must exclude `<JsonBlock>` (direct child `<button>`) from assistant Markdown root.
  assert.match(css, /\[data-chat-flow-kind="assistant-step"\] \[data-slot="conversation\.chat\.node"\] > div:not\(\[data-streaming\]\) > div > div\[class\]:not\(\[data-slot\]\):not\(:has\(> button\)\)/)

  // Balanced response container must keep ` ```math ` fences eligible without invalid nested `:has()`,
  // while still excluding wide tables, code blocks, and non-math custom fences.
  assert.match(
    css,
    /:not\(:has\(> button\)\):not\(:has\(\.md-table-wide, \.md-code-block, \[data-slot="conversation\.chat\.markdown\.fence"\] > :not\(\.katex-display\)\)\)/,
  )
  // CSS Selectors Level 4 forbids nested `:has()` inside `:has()`.
  assert.doesNotMatch(css, /:has\([^)]*:has\(/)

  // Must NOT blindly match generic `div[class]` (would break third-party custom fence plugins).
  assert.match(css, /> div\[class\]:not\(\.md-table-wide\):has\(> table\)/)
  assert.match(css, /> div\[class\] > \[data-slot="conversation\.chat\.markdown\.fence"\] > \.katex-display/)

  // Body lists exclude wide tables, code blocks, and fence slots; compact reasoning skips redundant wide-table/code-block exclusions.
  assert.match(css, /> ul:not\(:has\(\.md-table-wide, \.md-code-block, \[data-slot="conversation\.chat\.markdown\.fence"\]\)\)/)
  assert.match(css, /> ol:not\(:has\(\.md-table-wide, \.md-code-block, \[data-slot="conversation\.chat\.markdown\.fence"\]\)\)/)
  assert.match(css, /> section\[data-footnotes\] > ol:not\(:has\(\.md-table-wide, \.md-code-block, \[data-slot="conversation\.chat\.markdown\.fence"\]\)\)/)
  assert.match(css, /\[data-markdown-variant="compact"\] > ul:not\(:has\(\[data-slot="conversation\.chat\.markdown\.fence"\]\)\)/)
  assert.match(css, /\[data-markdown-variant="compact"\] > div\[class\]:has\(> table\)/)
  assert.match(css, /\[data-markdown-variant="compact"\] > ol:not\(:has\(\[data-slot="conversation\.chat\.markdown\.fence"\]\)\)/)

  // Covers expanded compaction summaries too.
  assert.match(css, /:is\(\[data-chat-flow-kind="compaction"\], \[data-chat-flow-kind="manual-compaction"\]\) button\[aria-expanded="true"\] \+ div > div\[class\]/)
})

test('resolveEsmEntryFromPackageJson and loadSchemastery handle nested exports, unexported package.json, and malformed manifests', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-cro-schemastery-'))
  const indexUrl = pathToFileURL(resolve(rootDir, 'src/index.js')).href
  try {
    // Case 1: Nested conditional exports (`exports['.'].node.import`) -> resolves ESM directly.
    const nestedHost = join(scratch, 'nested-host')
    const nestedPkg = join(nestedHost, 'node_modules/@deepseek-ai/schemastery')
    mkdirSync(join(nestedPkg, 'esm'), { recursive: true })
    writeFileSync(join(nestedHost, 'package.json'), JSON.stringify({ name: 'fake-dsh', private: true }))
    writeFileSync(join(nestedPkg, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/schemastery',
      type: 'module',
      exports: {
        '.': {
          node: { import: './esm/index.mjs', require: './cjs/index.cjs' },
        },
        './package.json': './package.json',
      },
    }))
    writeFileSync(join(nestedPkg, 'esm/index.mjs'), 'export default { marker: "nested-esm" }\n')

    assert.equal(resolveEsmEntryFromPackageJson(join(nestedPkg, 'package.json')), join(nestedPkg, 'esm/index.mjs'))
    const nestedOut = execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `const { loadSchemastery } = await import(${JSON.stringify(indexUrl)}); console.log(JSON.stringify(await loadSchemastery()));`,
    ], {
      env: { ...process.env, DSH_INSTALL_DIR: nestedHost },
      encoding: 'utf8',
    })
    assert.deepEqual(JSON.parse(nestedOut.trim()), { marker: 'nested-esm' })

    // Case 2: `./package.json` is NOT exported (`ERR_PACKAGE_PATH_NOT_EXPORTED`) -> falls back on SAME resolver!
    const restrictedHost = join(scratch, 'restricted-host')
    const restrictedPkg = join(restrictedHost, 'node_modules/@deepseek-ai/schemastery')
    mkdirSync(restrictedPkg, { recursive: true })
    writeFileSync(join(restrictedHost, 'package.json'), JSON.stringify({ name: 'fake-dsh', private: true }))
    writeFileSync(join(restrictedPkg, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/schemastery',
      exports: {
        '.': { require: './index.cjs', import: './index.mjs' },
      },
    }))
    writeFileSync(join(restrictedPkg, 'index.cjs'), 'module.exports = { marker: "same-resolver-fallback" }\n')
    writeFileSync(join(restrictedPkg, 'index.mjs'), 'export default { marker: "same-resolver-esm" }\n')

    const restrictedOut = execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `const { loadSchemastery } = await import(${JSON.stringify(indexUrl)}); console.log(JSON.stringify(await loadSchemastery()));`,
    ], {
      env: { ...process.env, DSH_INSTALL_DIR: restrictedHost },
      encoding: 'utf8',
    })
    assert.deepEqual(JSON.parse(restrictedOut.trim()), { marker: 'same-resolver-fallback' })

    // Case 3: Declared condition key order (`default` before `import` follows Node.js exports spec).
    const orderedPkg = join(scratch, 'ordered-pkg')
    mkdirSync(orderedPkg, { recursive: true })
    writeFileSync(join(orderedPkg, 'd.mjs'), 'export default "default"\n')
    writeFileSync(join(orderedPkg, 'i.mjs'), 'export default "import"\n')
    writeFileSync(join(orderedPkg, 'package.json'), JSON.stringify({
      name: 'ordered-pkg',
      exports: { '.': { default: './d.mjs', import: './i.mjs' } },
    }))
    assert.equal(resolveEsmEntryFromPackageJson(join(orderedPkg, 'package.json')), join(orderedPkg, 'd.mjs'))

    // Case 4: Explicit `null` condition blocks resolution (must NOT fall through to `default` or `main`).
    const nullBlockedPkg = join(scratch, 'null-blocked')
    mkdirSync(nullBlockedPkg, { recursive: true })
    writeFileSync(join(nullBlockedPkg, 'd.mjs'), 'export default "default"\n')
    writeFileSync(join(nullBlockedPkg, 'package.json'), JSON.stringify({
      name: 'null-blocked',
      main: './d.mjs',
      exports: { '.': { import: null, default: './d.mjs' } },
    }))
    assert.equal(resolveEsmEntryFromPackageJson(join(nullBlockedPkg, 'package.json')), undefined)

    // Case 5: Nested `null` blocks outer `default`, while unmatched nested object continues to next key.
    const nestedNullPkg = join(scratch, 'nested-null')
    mkdirSync(nestedNullPkg, { recursive: true })
    writeFileSync(join(nestedNullPkg, 'd.mjs'), 'export default "default"\n')
    writeFileSync(join(nestedNullPkg, 'package.json'), JSON.stringify({
      name: 'nested-null',
      exports: { '.': { node: { import: null }, default: './d.mjs' } },
    }))
    assert.equal(resolveEsmEntryFromPackageJson(join(nestedNullPkg, 'package.json')), undefined)

    const fallthroughPkg = join(scratch, 'fallthrough')
    mkdirSync(fallthroughPkg, { recursive: true })
    writeFileSync(join(fallthroughPkg, 'i.mjs'), 'export default "import"\n')
    writeFileSync(join(fallthroughPkg, 'package.json'), JSON.stringify({
      name: 'fallthrough',
      exports: { '.': { node: { require: './only-cjs.cjs' }, import: './i.mjs' } },
    }))
    assert.equal(resolveEsmEntryFromPackageJson(join(fallthroughPkg, 'package.json')), join(fallthroughPkg, 'i.mjs'))

    // Case 6: Malformed package.json JSON returns undefined gracefully without throwing.
    const badPkg = join(scratch, 'bad-package.json')
    writeFileSync(badPkg, '{ not valid json')
    assert.equal(resolveEsmEntryFromPackageJson(badPkg), undefined)

    // Case 7: Windows npm global shim (`<prefix>/dsh.cmd` -> `<prefix>/node_modules/@deepseek-ai/dsh`).
    const winPrefix = join(scratch, 'win-npm-prefix')
    const winDshDir = join(winPrefix, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(winDshDir, { recursive: true })
    writeFileSync(join(winPrefix, 'dsh.cmd'), '@ECHO off\r\nnode "%~dp0\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n')
    writeFileSync(join(winDshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2' }))
    assert.equal(discoverDshInstallDir({ PATH: winPrefix }), realpathSync(winDshDir))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('Host exports valid volatile Schemastery Config schema when DSH runtime is available', (t) => {
  if (Config) {
    assert.equal(Reflect.get(Config, Symbol.for('schemastery')), true)
    assert.deepEqual(readLiveConfig(Config({})), DEFAULT_CONFIG)
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      assert.equal(Config.dict[key].meta.volatile, true, `${key} should be volatile`)
    }
    return
  }

  const dshDir = discoverDshInstallDir()
  if (!dshDir) {
    t.skip('DSH runtime not installed in environment; set DSH_INSTALL_DIR to verify live Schemastery schema')
    return
  }

  const indexUrl = pathToFileURL(resolve(rootDir, 'src/index.js')).href
  const output = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `const mod = await import(${JSON.stringify(indexUrl)}); console.log(JSON.stringify({ isSchema: Reflect.get(mod.Config, Symbol.for('schemastery')) === true, defaults: mod.readLiveConfig(mod.Config({})), volatileKeys: Object.keys(mod.Config.dict).filter(k => mod.Config.dict[k].meta.volatile === true) }));`,
  ], {
    env: { ...process.env, DSH_INSTALL_DIR: dshDir },
    encoding: 'utf8',
  })
  const parsed = JSON.parse(output.trim())
  assert.equal(parsed.isSchema, true)
  assert.deepEqual(parsed.defaults, DEFAULT_CONFIG)
  assert.deepEqual(parsed.volatileKeys.sort(), Object.keys(DEFAULT_CONFIG).sort())
})

test('Host apply resolves settings namespace and reads live volatile config dynamically on both index-inject and config route', async () => {
  const indexListeners = []
  let registeredRoute
  let routeDisposed = false
  let effectCleanup

  const myFiber = { uid: 42 }
  const ctx = {
    fiber: myFiber,
    get(name) {
      if (name === 'configEditor') {
        return {
          entries() {
            return [
              { options: { id: 'other-plugin' }, fiber: { ctx: { fiber: { uid: 1 } } } },
              { options: { id: 'custom-render-opt' }, fiber: { ctx: { fiber: myFiber } } },
            ]
          },
        }
      }
      return undefined
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          on(event, fn) {
            if (event === 'webserver/index-inject') indexListeners.push(fn)
          },
        })
      }
      if (deps.includes('connection')) {
        cb({
          connection: {
            fetch: {
              register(route) {
                registeredRoute = route
                return () => { routeDisposed = true }
              },
            },
          },
          effect(fn) {
            effectCleanup = fn()
          },
        })
      }
    },
  }

  assert.equal(resolveSettingsNamespace(ctx), 'custom-render-opt')
  assert.equal(resolveSettingsNamespace({}), DEFAULT_SETTINGS_NS)

  const table = [
    { kind: 'global', name: '__OTHER__', value: 1 },
    { kind: 'global', name: BOOT_GLOBAL_NAME, value: { old: true } },
  ]
  applyBootConfigInjection(table, normalizeConfig({ mode: 'balanced' }))
  assert.equal(table.length, 2)
  assert.equal(table[0].name, '__OTHER__')
  assert.equal(table[1].value.mode, 'balanced')
  assert.equal('settingsNs' in table[1].value, false)

  let liveMode = 'block-only'
  let liveMathml = false
  let liveFixMath = true
  const volatileConfig = {
    enabled: { get: () => true },
    mode: { get: () => liveMode },
    responseIntrinsicHeightPx: { get: () => 800 },
    blockIntrinsicHeightPx: { get: () => 56 },
    hideKatexMathml: { get: () => liveMathml },
    fixMarkdownDisplayMath: { get: () => liveFixMath },
  }

  applyHost(ctx, volatileConfig)

  const freshTable = []
  for (const fn of indexListeners) fn(freshTable)
  assert.equal(freshTable.length, 1)
  assert.equal(freshTable[0].kind, 'global')
  assert.equal(freshTable[0].name, BOOT_GLOBAL_NAME)
  assert.equal(freshTable[0].value.mode, 'block-only')
  assert.equal(freshTable[0].value.fixMarkdownDisplayMath, true)
  assert.equal(freshTable[0].value.settingsNs, 'custom-render-opt')

  // Mutate volatile refs in place (as Cordis does without restarting fiber).
  liveMode = 'balanced'
  liveMathml = true
  liveFixMath = false

  assert.equal(registeredRoute.path, CONFIG_API_PATH)
  assert.equal(CONFIG_API_PATH, `/${CONFIG_API_ROUTE}`)
  assert.deepEqual(registeredRoute.methods, ['GET'])
  assert.equal(registeredRoute.requestBody, 'buffered')
  const res = await registeredRoute.fetch()
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const json = await res.json()
  assert.equal(json.ok, true)
  assert.equal(json.ns, 'custom-render-opt')
  assert.equal(json.config.mode, 'balanced')
  assert.equal(json.config.hideKatexMathml, true)
  assert.equal(json.config.fixMarkdownDisplayMath, false)

  effectCleanup()
  assert.equal(routeDisposed, true)
})

test('build-client.mjs stays in sync, preserves comments/newlines, handles RegExp/multi-exports/import-comments, and rejects unsupported syntax', () => {
  const actual = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  const expected = buildClientBundle(rootDir)
  assert.equal(actual, expected, 'dist/client.js must match buildClientBundle(rootDir)')
  // Host-only symbols must not leak into client bundle.
  assert.doesNotMatch(actual, /\bCONFIG_API_PATH\b/)
  assert.doesNotMatch(actual, /\bMODES\b/)
  // Must NOT glue `const { ... } = __modules[...];const ...` onto a single line.
  assert.doesNotMatch(actual, /__modules\[[^\]]+\];const\b/)

  // Lexical scanner must preserve post-import newlines/comments, support comments inside
  // import lists, handle RegExp literals containing quotes/braces/`/*`, and collect all
  // bindings in multi-declarator exports (`export const a = 1, b = 2`).
  const tricky = [
    '/*\nimport foo from "evil"\n*/',
    '// import bar from "evil"',
    'import { /* keep me */ a as renamed, // inline comment\n  b } from "./dep.js"',
    '/** JSDoc right after import must survive! */',
    'const re1 = /[\'"{}]/g',
    'const re2 = /\\/\\*.*\\*\\//',
    'export const msg = `line1\nimport fake from "nope"\n${renamed}`, extra = fn(1, 2), third = { x: b }',
  ].join('\n')
  const transformed = transformModuleSource(tricky, 'tricky.js', new Set(['./dep.js']))
  assert.deepEqual(transformed.exports, ['msg', 'extra', 'third'])
  assert.match(transformed.code, /const \{ a: renamed, b \} = __modules\["\.\/dep\.js"\];\n\/\*\* JSDoc right after import must survive! \*\//)
  assert.equal(transformed.code.includes('const re1 = /[\'"{}]/g'), true)
  assert.equal(transformed.code.includes('const re2 = /\\/\\*.*\\*\\//'), true)
  assert.match(transformed.code, /import fake from "nope"/)

  // Must fail loudly on unsupported import/export forms (including destructuring)
  // and on mid-stream negative delimiter depth (`} {`, `) (`, `] [`).
  assert.throws(() => transformModuleSource('import "./side-effect.js"', 'bad.js', new Set(['./side-effect.js'])), SyntaxError)
  assert.throws(() => transformModuleSource('import { x } from "external-pkg"', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('export default 123', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('export { x }', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('export const { a } = obj', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('export const a = 1, [b] = arr', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('export const a = 1 } {', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('const a = 1 } {', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('const a = 1 ) (', 'bad.js', new Set()), SyntaxError)
  assert.throws(() => transformModuleSource('const a = 1 ] [', 'bad.js', new Set()), SyntaxError)

  // Multi-line binary operator continuation before comma-separated exports.
  assert.deepEqual(
    transformModuleSource('export const A = "x"\n  + "y", B = 2', 'bin1.js', new Set()).exports,
    ['A', 'B'],
  )
  assert.deepEqual(
    transformModuleSource('export const A = x\n  === y, B = 2', 'bin2.js', new Set()).exports,
    ['A', 'B'],
  )
  assert.deepEqual(
    transformModuleSource('export const A = x\n  !== y\n  ? 1\n  : 2, B = 3', 'bin3.js', new Set()).exports,
    ['A', 'B'],
  )
  assert.deepEqual(
    transformModuleSource('export const A = 10\n  / 2\n  * 3\n  - 1, B = 4', 'bin4.js', new Set()).exports,
    ['A', 'B'],
  )
  // Non-continuing next lines (`++x`, `!x`, regex after arrow body `}`) must NOT over-capture.
  assert.deepEqual(
    transformModuleSource('export const A = 1\n++counter\nconst C = 2', 'asi1.js', new Set()).exports,
    ['A'],
  )
  assert.deepEqual(
    transformModuleSource('export const A = 1\n!flag && run()', 'asi2.js', new Set()).exports,
    ['A'],
  )
  assert.deepEqual(
    transformModuleSource('export const A = () => {}\n/[\'"]/.test("a")', 'asi3.js', new Set()).exports,
    ['A'],
  )

  // Disambiguate `/` (RegExp literal vs. division) after `}` and `)`.
  const regexVsDiv = [
    'export const divAfterObj = ({ a: 1 } / 2), afterObj = 9',
    'const divAfterFnExpr = function () {} / 2',
    'const divAfterClassExpr = class {} / 2',
    'const divAfterPropCall = obj.if(x) / 2',
    'function declFn() {} /[\'"]/.test(x)',
    'class DeclClass {} /\\/\\*/.test(x)',
    'if (x) /[\'"]/.test(x)',
    'while (x) /\\/\\*/.test(x)',
    'async function loop(b) { for await (const a of b) /[\'"{}]/.test(a) }',
    'const arrow = () => { return 1 }\n/[\'"]/.test("a")',
  ].join('\n')
  const parsedRegexVsDiv = transformModuleSource(regexVsDiv, 'regex-div.js', new Set())
  assert.deepEqual(parsedRegexVsDiv.exports, ['divAfterObj', 'afterObj'])
  assert.equal(parsedRegexVsDiv.code.includes('const divAfterObj = ({ a: 1 } / 2), afterObj = 9'), true)
  assert.equal(parsedRegexVsDiv.code.includes('if (x) /[\'"]/.test(x)'), true)
  assert.equal(parsedRegexVsDiv.code.includes('while (x) /\\/\\*/.test(x)'), true)
})

function loadBuiltClient(sandboxExtras = {}) {
  const code = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  let loaded
  const headChildren = []
  const document = {
    baseURI: sandboxExtras.baseURI ?? 'http://127.0.0.1:3080/sub/',
    head: {
      appendChild(el) {
        el.isConnected = true
        headChildren.push(el)
        return el
      },
    },
    createElement(tag) {
      const attrs = new Map()
      const el = {
        tagName: tag.toUpperCase(),
        textContent: '',
        isConnected: false,
        setAttribute(k, v) { attrs.set(k, String(v)) },
        getAttribute(k) { return attrs.get(k) ?? null },
        remove() {
          el.isConnected = false
          const idx = headChildren.indexOf(el)
          if (idx !== -1) headChildren.splice(idx, 1)
        },
      }
      return el
    },
  }
  const { window: extraWindow, baseURI: _ignored, ...restExtras } = sandboxExtras
  const win = {
    __ModuleLoader__: {
      load(reg) { loaded = reg },
    },
    ...extraWindow,
  }
  const sandbox = {
    window: win,
    document,
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    ...restExtras,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'dist/client.js' })
  return { loaded, headChildren, win, sandbox }
}

function flushMicrotasks() {
  return new Promise(r => setImmediate(r))
}

test('built dist/client.js reads valid boot global synchronously, rejects invalid boot globals, clears on dispose, and re-fetches on re-enable', async () => {
  const fetchedUrls = []
  const { loaded, headChildren, win } = loadBuiltClient({
    baseURI: 'http://127.0.0.1:3080/sub/',
    window: { [BOOT_GLOBAL_NAME]: { mode: 'block-only', hideKatexMathml: false } },
    async fetch(url) {
      fetchedUrls.push(url)
      return {
        ok: true,
        async json() {
          return { ok: true, ns: DEFAULT_SETTINGS_NS, config: { mode: 'balanced', hideKatexMathml: true } }
        },
      }
    },
  })

  assert.equal(loaded.id, PACKAGE_NAME)
  const plugin = loaded.factory()
  let cleanup
  plugin.apply({ effect(fn) { cleanup = fn() } })

  assert.equal(fetchedUrls.length, 0)
  assert.equal(headChildren.length, 1)
  assert.equal(headChildren[0].getAttribute('data-plugin'), PACKAGE_NAME)
  assert.doesNotMatch(headChildren[0].textContent, /katex-mathml/)
  assert.match(headChildren[0].textContent, /content-visibility: auto;/)

  cleanup()
  assert.equal(headChildren.length, 0)
  assert.equal(Object.prototype.hasOwnProperty.call(win, BOOT_GLOBAL_NAME), false)

  // Invalid non-object boot global (null) must NOT suppress Host config fetch.
  win[BOOT_GLOBAL_NAME] = null
  let cleanup2
  plugin.apply({ effect(fn) { cleanup2 = fn() } })
  // Zero flash before fetch resolves.
  assert.equal(headChildren[0].textContent, '')
  await flushMicrotasks()
  assert.deepEqual(fetchedUrls, [`http://127.0.0.1:3080/sub/${CONFIG_API_ROUTE}`])
  assert.match(headChildren[0].textContent, /katex-mathml/)
  assert.match(headChildren[0].textContent, /contain-intrinsic-size: auto 800px;/)
  cleanup2()
  assert.equal(headChildren.length, 0)
})

test('built dist/client.js avoids flash when Host returns { enabled: false } on HMR', async () => {
  let resolveFetch
  const { loaded, headChildren } = loadBuiltClient({
    baseURI: 'http://127.0.0.1:3080/',
    fetch() {
      return new Promise((r) => { resolveFetch = r })
    },
  })

  const plugin = loaded.factory()
  let cleanup
  plugin.apply({ effect(fn) { cleanup = fn() } })

  // Before fetch completes: empty stylesheet (zero flash of DEFAULT_CONFIG).
  assert.equal(headChildren.length, 1)
  assert.equal(headChildren[0].textContent, '')

  resolveFetch({
    ok: true,
    async json() {
      return { ok: true, config: { enabled: false } }
    },
  })
  await flushMicrotasks()
  assert.equal(headChildren[0].textContent, '')
  cleanup()
})

test('built dist/client.js ignores late fetch after cleanup() even if fetch ignores AbortSignal', async () => {
  let resolveFetch
  let aborted = false
  const { loaded, headChildren } = loadBuiltClient({
    baseURI: 'http://127.0.0.1:3080/',
    fetch(_url, opts) {
      opts?.signal?.addEventListener('abort', () => { aborted = true })
      return new Promise((r) => { resolveFetch = r })
    },
  })

  const plugin = loaded.factory()
  let cleanup
  plugin.apply({ effect(fn) { cleanup = fn() } })
  const styleEl = headChildren[0]

  cleanup()
  assert.equal(aborted, true)
  assert.equal(headChildren.length, 0)

  // Resolve late after cleanup: must not mutate removed styleEl.
  resolveFetch({
    ok: true,
    async json() {
      return { ok: true, config: { mode: 'balanced', hideKatexMathml: true } }
    },
  })
  await flushMicrotasks()
  assert.equal(styleEl.textContent, '')
  assert.equal(headChildren.length, 0)
})

test('built dist/client.js falls back cleanly to DEFAULT_CONFIG on non-200, invalid JSON, { ok: false }, or network error', async () => {
  const badResponses = [
    async () => ({ ok: false, status: 500 }),
    async () => ({ ok: true, async json() { throw new SyntaxError('bad json') } }),
    async () => ({ ok: true, async json() { return { ok: false } } }),
    async () => { throw new Error('network down') },
  ]

  for (const mockFetch of badResponses) {
    const { loaded, headChildren } = loadBuiltClient({
      baseURI: 'http://127.0.0.1:3080/',
      fetch: mockFetch,
    })
    const plugin = loaded.factory()
    let cleanup
    plugin.apply({ effect(fn) { cleanup = fn() } })
    await flushMicrotasks()
    assert.equal(headChildren.length, 1)
    assert.match(headChildren[0].textContent, /contain-intrinsic-size: auto 56px;/)
    assert.doesNotMatch(headChildren[0].textContent, /katex-mathml/)
    cleanup()
  }
})

test('built dist/client.js skips cold-start connection/reset, filters settings/document-updated by namespace, and uses __DSH_TRANSPORT__', async () => {
  const transportCalls = []
  const globalFetchCalls = []
  let currentGenId = 1
  let serverConfig = { mode: 'block-only', blockIntrinsicHeightPx: 56, hideKatexMathml: false }

  const { loaded, headChildren } = loadBuiltClient({
    baseURI: 'file:///app/index.html',
    window: {
      [BOOT_GLOBAL_NAME]: {
        mode: 'block-only',
        blockIntrinsicHeightPx: 56,
        hideKatexMathml: false,
        settingsNs: 'my-cro',
      },
    },
    __DSH_TRANSPORT__: {
      async fetch(route) {
        transportCalls.push(route)
        return {
          ok: true,
          async json() {
            return { ok: true, ns: 'my-cro', config: { ...serverConfig } }
          },
        }
      },
    },
    async fetch(url) {
      globalFetchCalls.push(url)
      throw new Error('should not call global fetch when __DSH_TRANSPORT__.fetch exists')
    },
  })

  const plugin = loaded.factory()
  const remoteListeners = new Map()
  const ctxListeners = new Map()
  const cleanups = []

  plugin.apply({
    effect(fn) { cleanups.push(fn()) },
    inject(deps, cb) {
      if (deps.includes('remote')) {
        cb({
          get(name) {
            if (name === 'connection') {
              return { generation: { getSnapshot: () => ({ id: currentGenId }) } }
            }
            return undefined
          },
          remote: {
            $on(event, fn) {
              remoteListeners.set(event, fn)
              return () => { remoteListeners.delete(event) }
            },
          },
          on(event, fn) {
            ctxListeners.set(event, fn)
            return () => { ctxListeners.delete(event) }
          },
          effect(fn) { cleanups.push(fn()) },
        })
      }
    },
  })

  // Cold boot: zero HTTP fetches.
  assert.equal(transportCalls.length, 0)
  assert.equal(globalFetchCalls.length, 0)

  // Initial connection/reset (generation 1) must NOT trigger a redundant cold-start GET.
  ctxListeners.get('connection/reset')()
  await new Promise(r => setTimeout(r, 170))
  assert.equal(transportCalls.length, 0)

  // Unrelated settings namespaces (models, general, shell, etc.) must be ignored.
  remoteListeners.get('settings/document-updated')('ui-settings-models', 3)
  remoteListeners.get('settings/document-updated')('ui-settings-general', 4)
  remoteListeners.get('settings/document-updated')('chat-render-opt', 5) // doesn't match custom 'my-cro'
  await new Promise(r => setTimeout(r, 170))
  assert.equal(transportCalls.length, 0)

  // Matching namespace triggers live update via __DSH_TRANSPORT__.
  serverConfig = { mode: 'balanced', responseIntrinsicHeightPx: 1100, blockIntrinsicHeightPx: 88, hideKatexMathml: true }
  remoteListeners.get('settings/document-updated')('my-cro', 6)
  await new Promise(r => setTimeout(r, 170))
  assert.deepEqual(transportCalls, [CONFIG_API_ROUTE])
  assert.match(headChildren[0].textContent, /contain-intrinsic-size: auto 88px;/)
  assert.match(headChildren[0].textContent, /contain-intrinsic-size: auto 1100px;/)
  assert.match(headChildren[0].textContent, /katex-mathml/)

  // Subsequent real reconnect (generation 2) DOES refresh cleanly.
  currentGenId = 2
  serverConfig = { enabled: false }
  ctxListeners.get('connection/reset')()
  await new Promise(r => setTimeout(r, 170))
  assert.equal(transportCalls.length, 2)
  assert.equal(headChildren[0].textContent, '')

  for (const fn of cleanups) fn?.()
  assert.equal(headChildren.length, 0)
  assert.equal(remoteListeners.size, 0)
  assert.equal(ctxListeners.size, 0)
})

test('normalizeMarkdownDisplayMath fixes glued multi-line $$ blocks across containers while strictly guarding code, HTML, frontmatter, and single-line math', () => {
  // Variant 2: both opening and closing `$$` glued to TeX content.
  assert.equal(
    normalizeMarkdownDisplayMath('Intro\n$$\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}$$\nOutro\n'),
    'Intro\n$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\nOutro\n',
  )

  // Variant 3: opening glued, closing already standalone.
  assert.equal(
    normalizeMarkdownDisplayMath('$$\\begin{aligned}\na &= b\n\\end{aligned}\n$$\nAfter'),
    '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\nAfter',
  )

  // Variant 4: opening standalone, closing glued.
  assert.equal(
    normalizeMarkdownDisplayMath('$$\n\\begin{aligned}\na &= b\n\\end{aligned}$$\nAfter'),
    '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\nAfter',
  )

  // Consecutive glued blocks, CRLF preservation, deeply indented closing line,
  // LaTeX `\\$$` (even backslashes), escaped `\$` inside block, and `\$$$` close.
  assert.equal(
    normalizeMarkdownDisplayMath('$$\\begin{aligned}\na &= 1\n\\end{aligned}$$\n$$\\begin{aligned}\nb &= 2\n\\end{aligned}$$'),
    '$$\n\\begin{aligned}\na &= 1\n\\end{aligned}\n$$\n$$\n\\begin{aligned}\nb &= 2\n\\end{aligned}\n$$',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('Before\r\n$$\\begin{aligned}\r\na &= b\r\n\\end{aligned}$$\r\nAfter\r\n'),
    'Before\r\n$$\r\n\\begin{aligned}\r\na &= b\r\n\\end{aligned}\r\n$$\r\nAfter\r\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('$$\\begin{aligned}\n      a &= b\n      \\end{aligned}$$\nAfter'),
    '$$\n\\begin{aligned}\n      a &= b\n      \\end{aligned}\n$$\nAfter',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('$$a = 1\nb = 2 \\\\$$\nAfter'),
    '$$\na = 1\nb = 2 \\\\\n$$\nAfter',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('$$x = \\$5\ny = \\$$$\nAfter'),
    '$$\nx = \\$5\ny = \\$\n$$\nAfter',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('$$$\\begin{aligned}\na &= b\n\\end{aligned}$$$\nAfter'),
    '$$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$$\nAfter',
  )

  // Blockquotes (single, nested, and tab-expanded `>\t`) and list items
  // (direct, continuation, multi-space markers, and tab markers).
  assert.equal(
    normalizeMarkdownDisplayMath('> $$\\begin{aligned}\n> a &= b\n> \\end{aligned}$$\n>\n> Next'),
    '> $$\n> \\begin{aligned}\n> a &= b\n> \\end{aligned}\n> $$\n>\n> Next',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('> > $$\\begin{aligned}\n> > a &= b\n> > \\end{aligned}$$'),
    '> > $$\n> > \\begin{aligned}\n> > a &= b\n> > \\end{aligned}\n> > $$',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('>\t$$\\begin{aligned}\n>\ta &= b\n>\t\\end{aligned}$$'),
    '>\t$$\n>   \\begin{aligned}\n>\ta &= b\n>\t\\end{aligned}\n>   $$',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('   >\t$$\\begin{aligned}\n   >\ta &= b\n   >\t\\end{aligned}$$'),
    '   >\t$$\n>    \\begin{aligned}\n   >\ta &= b\n   >\t\\end{aligned}\n>    $$',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('>\t>\t$$\\begin{aligned}\n>\t>\ta &= b\n>\t>\t\\end{aligned}$$'),
    '>\t>\t$$\n> >   \\begin{aligned}\n>\t>\ta &= b\n>\t>\t\\end{aligned}\n> >   $$',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('> \t$$\\begin{aligned}\n> \ta &= b\n> \t\\end{aligned}$$'),
    '> \t$$\n>   \\begin{aligned}\n> \ta &= b\n> \t\\end{aligned}\n>   $$',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('>\t- $$\\begin{aligned}\n>\t  a &= b\n>\t  \\end{aligned}$$'),
    '>\t- $$\n>     \\begin{aligned}\n>\t  a &= b\n>\t  \\end{aligned}\n>     $$',
  )
  // Tab-expanded list + blockquote (`1. x\n\n\t>\t $$`) must emit pure spaces so a
  // shifted tab never inflates to 4 columns and breaks the generated closing `$$`.
  assert.equal(
    normalizeMarkdownDisplayMath('1. x\n\n\t>\t $$\\begin{aligned}\n\t>\t a &= b\n\t>\t \\end{aligned}$$\n\t>\n\t> ## Next\n'),
    '1. x\n\n\t>\t $$\n   >    \\begin{aligned}\n\t>\t a &= b\n\t>\t \\end{aligned}\n   >    $$\n\t>\n\t> ## Next\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('>\t> $$\\begin{aligned}\n>\t> a &= b\n>\t> \\end{aligned}$$\n>\t>\n>\t> ## Next\n'),
    '>\t> $$\n> > \\begin{aligned}\n>\t> a &= b\n>\t> \\end{aligned}\n> > $$\n>\t>\n>\t> ## Next\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('- $$\\begin{aligned}\n  a &= b\n  \\end{aligned}$$\n- Next'),
    '- $$\n  \\begin{aligned}\n  a &= b\n  \\end{aligned}\n  $$\n- Next',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('10. Item\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n\nAfter'),
    '10. Item\n\n    $$\n    \\begin{aligned}\n    a &= b\n    \\end{aligned}\n    $$\n\nAfter',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('-   Item\n\n      $$\\begin{aligned}\n      a &= b\n      \\end{aligned}$$\n'),
    '-   Item\n\n      $$\n      \\begin{aligned}\n      a &= b\n      \\end{aligned}\n      $$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('10.   Item\n\n        $$\\begin{aligned}\n        a &= b\n        \\end{aligned}$$\n'),
    '10.   Item\n\n        $$\n        \\begin{aligned}\n        a &= b\n        \\end{aligned}\n        $$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('-\tItem\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n'),
    '-\tItem\n\n    $$\n    \\begin{aligned}\n    a &= b\n    \\end{aligned}\n    $$\n',
  )

  // CommonMark §4.6 Type 1 HTML block closes on ANY of </pre|script|style|textarea>,
  // so glued math immediately after `</script>` inside `<pre>` IS real math and must be fixed.
  assert.equal(
    normalizeMarkdownDisplayMath('<pre>\n</script>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</pre>\n'),
    '<pre>\n</script>\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n</pre>\n',
  )
  // Type 6 HTML block ends at a blank line, so glued math AFTER the blank line is fixed.
  assert.equal(
    normalizeMarkdownDisplayMath('<div>\nkeep\n</div>\n\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '<div>\nkeep\n</div>\n\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )
  // Type 7 HTML block cannot interrupt a paragraph, so glued math following it is fixed.
  assert.equal(
    normalizeMarkdownDisplayMath('Paragraph\n<custom-el>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</custom-el>\n'),
    'Paragraph\n<custom-el>\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n</custom-el>\n',
  )

  // Blockquote without space before list (`>- $$`), nested quotes, and blockquotes inside
  // >=4-col or nested lists (`10. item\n\n    > $$`, `- outer\n  - inner\n    > $$`).
  assert.equal(
    normalizeMarkdownDisplayMath('>- $$\\begin{aligned}\n>   a &= b\n>   \\end{aligned}$$\n>\n> ## Next\n'),
    '>- $$\n>   \\begin{aligned}\n>   a &= b\n>   \\end{aligned}\n>   $$\n>\n> ## Next\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('>>- $$\\begin{aligned}\n>>   a &= b\n>>   \\end{aligned}$$\n'),
    '>>- $$\n> >   \\begin{aligned}\n>>   a &= b\n>>   \\end{aligned}\n> >   $$\n',
  )
  // Lazy continuation Type 7 HTML tags / indented lines / `===` after a blockquote or list
  // paragraph must not open a top-level HTML Type 7 block that hides subsequent `$$` math.
  assert.equal(
    normalizeMarkdownDisplayMath('> hello\n<span>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '> hello\n<span>\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('- hello\n<span>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '- hello\n<span>\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('> hello\n    lazy indented\n<span>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '> hello\n    lazy indented\n<span>\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('- hello\n===\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n'),
    '- hello\n===\n\n    $$\n    \\begin{aligned}\n    a &= b\n    \\end{aligned}\n    $$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('> > hello\n> <span>\n> $$\\begin{aligned}\n> a &= b\n> \\end{aligned}$$\n'),
    '> > hello\n> <span>\n> $$\n> \\begin{aligned}\n> a &= b\n> \\end{aligned}\n> $$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('10. item\n\n    > $$\\begin{aligned}\n    > a &= b\n    > \\end{aligned}$$\n'),
    '10. item\n\n    > $$\n    > \\begin{aligned}\n    > a &= b\n    > \\end{aligned}\n    > $$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('- outer\n  - inner\n    > $$\\begin{aligned}\n    > a &= b\n    > \\end{aligned}$$\n'),
    '- outer\n  - inner\n    > $$\n    > \\begin{aligned}\n    > a &= b\n    > \\end{aligned}\n    > $$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('> - > $$\\begin{aligned}\n>   > a &= b\n>   > \\end{aligned}$$\n'),
    '> - > $$\n>   > \\begin{aligned}\n>   > a &= b\n>   > \\end{aligned}\n>   > $$\n',
  )
  // Unclosed code fence / <pre> / <div> inside a list item ends when the list item exits.
  assert.equal(
    normalizeMarkdownDisplayMath('- ```tex\n  code\n\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '- ```tex\n  code\n\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('- <pre>\n  html\n\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '- <pre>\n  html\n\n$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )
  // Leading UTF-8 BOM without YAML frontmatter is preserved while fixing the first block.
  assert.equal(
    normalizeMarkdownDisplayMath('\uFEFF$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n'),
    '\uFEFF$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
  )

  // Leading YAML frontmatter is preserved verbatim while body math is fixed.
  assert.equal(
    normalizeMarkdownDisplayMath('---\ntitle: |\n  $$\\begin{aligned}\n  keep = 1\n  \\end{aligned}$$\n---\n$$\\begin{aligned}\nfix &= 2\n\\end{aligned}$$\n'),
    '---\ntitle: |\n  $$\\begin{aligned}\n  keep = 1\n  \\end{aligned}$$\n---\n$$\n\\begin{aligned}\nfix &= 2\n\\end{aligned}\n$$\n',
  )

  // Strict false-positive guards: every untouched input must return the exact same string reference.
  const untouched = [
    'Plain text without math',
    '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n',
    'Before\n$$\\Delta c_v = s_v - o_v$$\nAfter\n',
    '$$a = 1$$ and $$b = 2$$\n',
    '```markdown\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n```\n',
    '~~~\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n~~~\n',
    '- Example:\n  ```tex\n  $$\\begin{aligned}\n  a &= b\n  \\end{aligned}$$\n  ```\n',
    '> ```tex\n> $$\\begin{aligned}\n> a &= b\n> \\end{aligned}$$\n> ```\n',
    'Example:\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '- Example:\n\n      $$\\begin{aligned}\n      a &= b\n      \\end{aligned}$$\n',
    '-     $$\\begin{aligned}\n      a &= b\n      \\end{aligned}$$\n',
    // List-item dedent exit mid-math must abort rather than emit an orphan `$$` outside the list.
    '- $$\n  a = 1\nb = 2$$\n\n## Next\n',
    '- $$\\begin{aligned}\na &= b\n  \\end{aligned}$$\n\n## Next\n',
    '- $$\\begin{aligned}\n  a &= b\n\\end{aligned}$$\n\n## Next\n',
    // Thematic breaks, Setext underlines, non-interrupting ordered/empty lists, ATX headings,
    // and blank-terminated empty lists must never pollute list indentation for subsequent 4-space code.
    '- - -\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '* * *\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '> - - -\n>\n>     $$\\begin{aligned}\n>     a &= b\n>     \\end{aligned}$$\n',
    'Heading\n-\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    'Some text\n2. Not a list\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    'Some text\n0. Not a list\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    'Some text\n01. Not a list\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    'Some text\n*\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    'Some text\n1.\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '-\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '# Heading\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '>\t  $$\\begin{aligned}\n>\t  a &= b\n>\t  \\end{aligned}$$\n',
    '   >\t $$\\begin{aligned}\n   >\t a &= b\n   >\t \\end{aligned}$$\n',
    '>\t\t$$\\begin{aligned}\n>\t\ta &= b\n>\t\t\\end{aligned}$$\n',
    '<pre>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</pre>\n',
    '<!--\n\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n-->\n',
    '<?xml\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n?>\n',
    '<!DOCTYPE\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n>\n',
    '<!doctype\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n>\n',
    '<![CDATA[\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n]]>\n',
    '<div>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</div>\n',
    // Deeper empty blockquote line (`> >`) inside depth-1 HTML Type 6 does NOT end the HTML block.
    '> <div>\n> >\n> $$\\begin{aligned}\n> a &= b\n> \\end{aligned}$$\n> </div>\n',
    '<details>\n<summary>Proof</summary>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</details>\n',
    '<search>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</search>\n',
    '<custom-el>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n</custom-el>\n',
    // Lazy Type 7 stays inside `prevContainers` when the next line re-enters `prevContainers`,
    // and opens a top-level HTML block after a heading, blank line, or new container.
    '> hello\n<span>\n> $$\\begin{aligned}\n> a &= b\n> \\end{aligned}$$\n',
    '- hello\n<span>\n  $$\\begin{aligned}\n  a &= b\n  \\end{aligned}$$\n',
    '> hello\n<span>\n<span>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n',
    '- hello\n> <span>\n> $$\\begin{aligned}\n> a &= b\n> \\end{aligned}$$\n',
    '> # Heading\n<span>\n$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n',
    '> hello\n    lazy indented\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n',
    '---\ntitle: |\n  $$\\begin{aligned}\n  a &= b\n  \\end{aligned}$$\n---\nNormal body\n',
    '$$500 budget\n```js\nconst x = 1\n```\n$$\n',
    '$$ typo\n\n$$u_v = 1$$\n',
    '$$\\text{cost} = \\$$\nAfter\n',
  ]
  for (const sample of untouched) {
    assert.strictEqual(normalizeMarkdownDisplayMath(sample), sample)
  }
})

test('normalizeMarkdownDisplayMath restores full AST and zero KaTeX errors on DSH bundled parser when DSH runtime is available', async (t) => {
  const dshDir = discoverDshInstallDir()
  const frontendAssets = dshDir
    ? join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'assets')
    : undefined
  if (!frontendAssets || !existsSync(frontendAssets)) {
    t.skip('DSH web frontend assets not available; set DSH_INSTALL_DIR to verify against bundled micromark + KaTeX')
    return
  }

  const normalizerUrl = pathToFileURL(resolve(rootDir, 'src/markdown-math.js')).href
  const verifyScript = `
    import fs from 'node:fs'
    import path from 'node:path'
    import { pathToFileURL } from 'node:url'
    import { normalizeMarkdownDisplayMath } from ${JSON.stringify(normalizerUrl)}

    function skip(reason) {
      console.log(JSON.stringify({ skipped: true, reason }))
      process.exit(0)
    }

    globalThis.window = globalThis
    globalThis.self = globalThis
    globalThis.document = { compatMode: 'CSS1Compat', createElement: () => ({ style: {} }) }

    const assetsDir = ${JSON.stringify(frontendAssets)}
    const files = fs.readdirSync(assetsDir)
    const vendorFile = files.find(f => /^vendor-.*\\.js$/.test(f))
    const indexMapFile = files.find(f => /^index-.*\\.js\\.map$/.test(f))
    if (!vendorFile || !indexMapFile) skip('DSH frontend vendor/index sourcemap layout changed')
    const indexJsFile = indexMapFile.replace(/\\.map$/, '')
    if (!fs.existsSync(path.join(assetsDir, indexJsFile))) skip('DSH frontend index bundle missing')

    const vendorMod = await import(pathToFileURL(path.join(assetsDir, vendorFile)).href)
    const indexJs = fs.readFileSync(path.join(assetsDir, indexJsFile), 'utf8')
    const indexMap = JSON.parse(fs.readFileSync(path.join(assetsDir, indexMapFile), 'utf8'))
    const uiPrimIndex = Array.isArray(indexMap.sources)
      ? indexMap.sources.findIndex(s => typeof s === 'string' && s.includes('ui-primitives'))
      : -1
    const uiPrimSrc = uiPrimIndex >= 0 ? indexMap.sourcesContent?.[uiPrimIndex] : undefined
    if (typeof uiPrimSrc !== 'string') skip('ui-primitives sourcemap entry not found')

    const impMatch = indexJs.match(/import\\{([^}]+)\\}from"\\.\\/vendor-[^"]+\\.js"/)
    if (!impMatch) skip('vendor import list pattern not found in index bundle')
    const imp = {}
    for (const part of impMatch[1].split(',')) {
      const [exp, loc] = part.split(' as ')
      imp[loc || exp] = vendorMod[exp]
    }
    const stPos = indexJs.indexOf('singleTilde')
    if (stPos === -1) skip('parseGfmWithMath signature anchor not found')
    const mCalls = indexJs.slice(stPos, stPos + 450).match(/return\\s+\\w+\\((\\w+)\\(e,\\{extensions:\\[(\\w+)\\(\\w+\\),(\\w+)\\(\\),(\\w+)\\(\\),(\\w+)\\(\\)\\],mdastExtensions:\\[(\\w+)\\(\\),(\\w+)\\(\\)/)
    if (!mCalls) skip('micromark extension call signature changed in DSH frontend build')
    const [, fromMdSym, gfmSym, , , mathSym, gfmFromSym, mathFromSym] = mCalls
    const fromMarkdown = imp[fromMdSym]
    const gfm = imp[gfmSym]
    const math = imp[mathSym]
    const gfmFromMarkdown = imp[gfmFromSym]
    const mathFromMarkdown = imp[mathFromSym]
    const katex = Object.values(vendorMod).find(v => v && typeof v.renderToString === 'function' && typeof v.ParseError === 'function')

    const fmPos = indexJs.indexOf('sameLineDollarMathFlow')
    if (fmPos === -1) skip('mathCompatibility anchor not found')
    const fnSlice = indexJs.slice(Math.max(0, fmPos - 2500), fmPos)
    const mleMatch = fnSlice.match(/!==\\w+\\.eof&&!(\\w+)\\(\\w+\\)/)
    const fsMatch = fnSlice.match(/return (\\w+)\\(\\w+,\\w+,\\w+\\.linePrefix/)
    const markdownLineEnding = mleMatch ? imp[mleMatch[1]] : undefined
    const factorySpace = fsMatch ? imp[fsMatch[1]] : undefined

    const startMarker = '//#region lib/types/markdown/mathCompatibility.js'
    const endMarker = '//#region lib/types/markdown/windows-path-destinations.js'
    const startIdx = uiPrimSrc.indexOf(startMarker)
    const endIdx = uiPrimSrc.indexOf(endMarker)
    if (
      !fromMarkdown || !gfm || !math || !gfmFromMarkdown || !mathFromMarkdown
      || !katex || !markdownLineEnding || !factorySpace
      || startIdx === -1 || endIdx === -1 || endIdx <= startIdx
    ) {
      skip('DSH frontend minified/sourcemap internals changed; skipping bundled parser probe')
    }

    const compatBlock = uiPrimSrc.slice(startIdx, endIdx)
    const mathCompatibility = new Function('codes', 'types', 'constants', 'factorySpace', 'markdownLineEnding', compatBlock + '\\nreturn mathCompatibility;')(
      { backslash: 92, leftParenthesis: 40, rightParenthesis: 41, leftSquareBracket: 91, rightSquareBracket: 93, dollarSign: 36, eof: null },
      { characterEscape: 'characterEscape', lineEnding: 'lineEnding', chunkString: 'chunkString', linePrefix: 'linePrefix', whitespace: 'whitespace' },
      { tabSize: 4 },
      factorySpace,
      markdownLineEnding,
    )

    function inspect(md) {
      const tree = fromMarkdown(md, {
        extensions: [gfm({ singleTilde: false }), mathCompatibility(), math()],
        mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
      })
      let mathCount = 0
      let errorCount = 0
      let htmlCount = 0
      const walk = (node) => {
        if (node.type === 'html') htmlCount += 1
        if (node.type === 'math' || node.type === 'inlineMath') {
          mathCount += 1
          try {
            katex.renderToString(node.value, { displayMode: node.type === 'math', throwOnError: true, strict: false })
          } catch {
            errorCount += 1
          }
        }
        if (Array.isArray(node.children)) node.children.forEach(walk)
      }
      walk(tree)
      return { topBlocks: tree.children.length, mathCount, errorCount, htmlCount }
    }

    const sample = [
      '# Title',
      '',
      '$$\\\\Delta c_v = s_v - o_v$$',
      '',
      '$$\\\\begin{aligned}',
      '\\\\max_x & \\\\sum_v w_v x_v \\\\\\\\',
      '\\\\text{s.t.} & x_v \\\\le x_{p(v)}',
      '\\\\end{aligned}$$',
      '',
      '## Next Section',
      '',
      'Inline $x_v \\\\in \\\\{0,1\\\\}$ and single-line display:',
      '',
      '$$u_v = w_v / \\\\Delta c_v$$',
      '',
      '## Final Section',
      '',
      'Done.',
    ].join('\\n')

    const edgeCases = {
      type1CrossClose: '<pre>\\n</script>\\n$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\n</pre>',
      multiSpaceList: '-   Item\\n\\n      $$\\\\begin{aligned}\\n      a &= b\\n      \\\\end{aligned}$$',
      blockquoteTab: '>\\t$$\\\\begin{aligned}\\n>\\ta &= b\\n>\\t\\\\end{aligned}$$',
      htmlType6Div: '<div>\\n$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\n</div>',
      quoteListNoSpace: '>- $$\\\\begin{aligned}\\n>   a &= b\\n>   \\\\end{aligned}$$\\n>\\n> ## Next\\n',
      listExitMid: '- $$\\n  a = 1\\nb = 2$$\\n\\n## Next\\n',
      hrBeforeCode: '- - -\\n\\n    $$\\\\begin{aligned}\\n    a &= b\\n    \\\\end{aligned}$$\\n',
      setextBeforeCode: 'Heading\\n-\\n\\n    $$\\\\begin{aligned}\\n    a &= b\\n    \\\\end{aligned}$$\\n',
      paraTwoDotCode: 'Some text\\n2. Not a list\\n\\n    $$\\\\begin{aligned}\\n    a &= b\\n    \\\\end{aligned}$$\\n',
      quoteHtmlDeeperEmpty: '> <div>\\n> >\\n> $$\\\\begin{aligned}\\n> a &= b\\n> \\\\end{aligned}$$\\n> </div>\\n',
      list4QuoteMath: '10. item\\n\\n    > $$\\\\begin{aligned}\\n    > a &= b\\n    > \\\\end{aligned}$$\\n\\n    ## After\\n',
      listUnclosedFenceMath: '- \\x60\\x60\\x60tex\\n  code\\n\\n$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\n\\n## After\\n',
      bomGluedMath: '\\uFEFF$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\n\\n## Next\\n',
      tabShiftListQuote: '1. x\\n\\n\\t>\\t $$\\\\begin{aligned}\\n\\t>\\t a &= b\\n\\t>\\t \\\\end{aligned}$$\\n\\t>\\n\\t> ## Next\\n',
      lazyQuoteHtml7: '> hello\\n<span>\\n$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\n\\n## Next\\n',
      lazyListHtml7: '- hello\\n<span>\\n$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\n\\n## Next\\n',
      lazyQuoteSpanReenter: '> hello\\n<span>\\n> $$\\\\begin{aligned}\\n> a &= b\\n> \\\\end{aligned}$$\\n',
      openFullWidthCloseAscii: '$$\\u3000\\na = b\\n$$\\n\\n## Next\\n',
      standaloneCloseFullWidth: '$$\\na = b\\n$$\\u3000\\n\\n## Next\\n',
      gluedCloseFullWidth: '$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\u3000\\n\\n## Next\\n',
      gluedCloseNbsp: '$$\\\\begin{aligned}\\na &= b\\n\\\\end{aligned}$$\\u00A0\\n\\n## Next\\n',
      quoteTabCloseFullWidth: '>\\t$$\\n>\\ta = b\\n>\\t$$\\u3000\\n>\\n> ## Next\\n',
    }
    const edges = {}
    for (const [k, md] of Object.entries(edgeCases)) {
      const normalized = normalizeMarkdownDisplayMath(md)
      edges[k] = {
        changed: normalized !== md,
        before: inspect(md),
        after: inspect(normalized),
      }
    }

    const before = inspect(sample)
    const after = inspect(normalizeMarkdownDisplayMath(sample))
    console.log(JSON.stringify({ skipped: false, before, after, edges }))
  `

  const rawOut = execFileSync(process.execPath, ['--input-type=module', '-e', verifyScript], { encoding: 'utf8' })
  const result = JSON.parse(rawOut.trim())
  if (result.skipped) {
    t.skip(result.reason)
    return
  }
  const { before, after, edges } = result
  // Without normalization, the glued multi-line `$$` swallows Sections 2 & 3 and breaks KaTeX.
  assert.equal(before.topBlocks, 3)
  assert.equal(before.errorCount, 1)
  // After normalization, all 8 top-level blocks and all 4 math nodes parse with 0 KaTeX errors.
  assert.equal(after.topBlocks, 8)
  assert.equal(after.mathCount, 4)
  assert.equal(after.errorCount, 0)
  // Edge cases verified directly against DSH's real micromark + KaTeX:
  assert.equal(edges.type1CrossClose.changed, true)
  assert.equal(edges.type1CrossClose.before.errorCount, 1)
  assert.equal(edges.type1CrossClose.after.errorCount, 0)
  assert.equal(edges.multiSpaceList.changed, true)
  assert.equal(edges.multiSpaceList.before.errorCount, 1)
  assert.equal(edges.multiSpaceList.after.errorCount, 0)
  assert.equal(edges.blockquoteTab.changed, true)
  assert.equal(edges.blockquoteTab.before.errorCount, 1)
  assert.equal(edges.blockquoteTab.after.errorCount, 0)
  assert.equal(edges.htmlType6Div.changed, false)
  assert.equal(edges.htmlType6Div.after.htmlCount, 1)
  assert.equal(edges.htmlType6Div.after.mathCount, 0)
  assert.equal(edges.quoteListNoSpace.changed, true)
  assert.equal(edges.quoteListNoSpace.before.errorCount, 1)
  assert.equal(edges.quoteListNoSpace.after.errorCount, 0)
  assert.equal(edges.listExitMid.changed, false)
  assert.equal(edges.listExitMid.after.errorCount, 0)
  assert.equal(edges.listExitMid.after.topBlocks, 3)
  assert.equal(edges.hrBeforeCode.changed, false)
  assert.equal(edges.hrBeforeCode.after.mathCount, 0)
  assert.equal(edges.setextBeforeCode.changed, false)
  assert.equal(edges.setextBeforeCode.after.mathCount, 0)
  assert.equal(edges.paraTwoDotCode.changed, false)
  assert.equal(edges.paraTwoDotCode.after.mathCount, 0)
  assert.equal(edges.quoteHtmlDeeperEmpty.changed, false)
  assert.equal(edges.quoteHtmlDeeperEmpty.after.htmlCount, 1)
  assert.equal(edges.quoteHtmlDeeperEmpty.after.mathCount, 0)
  assert.equal(edges.list4QuoteMath.changed, true)
  assert.equal(edges.list4QuoteMath.before.errorCount, 1)
  assert.equal(edges.list4QuoteMath.after.errorCount, 0)
  assert.equal(edges.listUnclosedFenceMath.changed, true)
  assert.equal(edges.listUnclosedFenceMath.before.errorCount, 1)
  assert.equal(edges.listUnclosedFenceMath.after.errorCount, 0)
  assert.equal(edges.bomGluedMath.changed, true)
  assert.equal(edges.bomGluedMath.before.errorCount, 1)
  assert.equal(edges.bomGluedMath.after.errorCount, 0)
  assert.equal(edges.bomGluedMath.after.topBlocks, 2)
  assert.equal(edges.tabShiftListQuote.changed, true)
  assert.equal(edges.tabShiftListQuote.before.errorCount, 1)
  assert.equal(edges.tabShiftListQuote.after.errorCount, 0)
  assert.equal(edges.lazyQuoteHtml7.changed, true)
  assert.equal(edges.lazyQuoteHtml7.before.errorCount, 1)
  assert.equal(edges.lazyQuoteHtml7.after.errorCount, 0)
  assert.equal(edges.lazyListHtml7.changed, true)
  assert.equal(edges.lazyListHtml7.before.errorCount, 1)
  assert.equal(edges.lazyListHtml7.after.errorCount, 0)
  assert.equal(edges.lazyQuoteSpanReenter.changed, false)
  assert.equal(edges.lazyQuoteSpanReenter.after.htmlCount, 1)
  assert.equal(edges.lazyQuoteSpanReenter.after.mathCount, 0)
  assert.equal(edges.openFullWidthCloseAscii.changed, false)
  assert.equal(edges.openFullWidthCloseAscii.after.errorCount, 0)
  assert.equal(edges.openFullWidthCloseAscii.after.topBlocks, 2)
  assert.equal(edges.standaloneCloseFullWidth.changed, true)
  assert.equal(edges.standaloneCloseFullWidth.before.errorCount, 1)
  assert.equal(edges.standaloneCloseFullWidth.after.errorCount, 0)
  assert.equal(edges.standaloneCloseFullWidth.after.topBlocks, 2)
  assert.equal(edges.gluedCloseFullWidth.changed, true)
  assert.equal(edges.gluedCloseFullWidth.before.errorCount, 1)
  assert.equal(edges.gluedCloseFullWidth.after.errorCount, 0)
  assert.equal(edges.gluedCloseFullWidth.after.topBlocks, 2)
  assert.equal(edges.gluedCloseNbsp.changed, true)
  assert.equal(edges.gluedCloseNbsp.before.errorCount, 1)
  assert.equal(edges.gluedCloseNbsp.after.errorCount, 0)
  assert.equal(edges.gluedCloseNbsp.after.topBlocks, 2)
  assert.equal(edges.quoteTabCloseFullWidth.changed, true)
  assert.equal(edges.quoteTabCloseFullWidth.before.errorCount, 1)
  assert.equal(edges.quoteTabCloseFullWidth.after.errorCount, 0)
})

function createMockSlotsHarness({ exposeGetVersion = true } = {}) {
  const entriesBySlot = new Map()
  const versionsBySlot = new Map()
  const listenersBySlot = new Map()
  const injectionsBySlot = new Map()
  const declaredSlots = new Set()
  const abdicated = new WeakSet()
  const errorListeners = new Set()

  function getVersion(slotKey) {
    return versionsBySlot.get(slotKey) ?? 0
  }

  function notify(slotKey) {
    versionsBySlot.set(slotKey, getVersion(slotKey) + 1)
    const subs = listenersBySlot.get(slotKey)
    if (!subs) return
    for (const fn of [...subs]) fn()
  }

  function entries(slotKey) {
    return entriesBySlot.get(slotKey) ?? []
  }

  function entriesOfSlot(slotKey) {
    if (!declaredSlots.has(slotKey)) return []
    const seenKeys = new Set()
    const winners = []
    for (const entry of entries(slotKey)) {
      if (abdicated.has(entry)) continue
      const k = entry.options?.key
      if (seenKeys.has(k)) continue
      seenKeys.add(k)
      winners.push(entry)
    }
    return winners
  }

  function onEntryError(fn) {
    errorListeners.add(fn)
    return () => { errorListeners.delete(fn) }
  }

  function abdicate(slotKey, entry, err = new Error('boom')) {
    abdicated.add(entry)
    notify(slotKey)
    for (const fn of [...errorListeners]) {
      fn(slotKey, entry, err, { abdicated: true })
    }
  }

  function register(options, component) {
    const slotKey = options.name
    if (!declaredSlots.has(slotKey)) {
      throw new Error(`slot "${slotKey}" is not declared`)
    }
    const list = entries(slotKey)
    const prio = options.priority ?? 0
    if (list.some(e => e.options.key === options.key && (e.options.priority ?? 0) === prio)) {
      throw new Error(`duplicate priority ${prio} for key ${options.key}`)
    }
    const entry = {
      component,
      options: { key: options.key, priority: options.priority },
      ...(options.locale !== undefined ? { locale: options.locale } : {}),
      ...(options.store !== undefined ? { store: options.store } : {}),
      ...(options.inject !== undefined ? { inject: options.inject } : {}),
      ...(options.children !== undefined ? { children: options.children } : {}),
    }
    const next = [...list, entry].sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
    entriesBySlot.set(slotKey, next)
    notify(slotKey)
    return () => {
      const cur = entries(slotKey)
      if (!cur.includes(entry)) return
      entriesBySlot.set(slotKey, cur.filter(e => e !== entry))
      notify(slotKey)
    }
  }

  function declare(slotKey) {
    declaredSlots.add(slotKey)
    const hooks = injectionsBySlot.get(slotKey)
    if (hooks) {
      for (const hook of [...hooks]) {
        if (!hook.activeCleanup) hook.activeCleanup = hook.cb()
      }
    }
  }

  function collapse(slotKey) {
    declaredSlots.delete(slotKey)
    entriesBySlot.set(slotKey, [])
    const hooks = injectionsBySlot.get(slotKey)
    if (hooks) {
      for (const hook of [...hooks]) {
        hook.activeCleanup?.()
        hook.activeCleanup = undefined
      }
    }
    notify(slotKey)
  }

  function inject(slotKey, cb) {
    let hooks = injectionsBySlot.get(slotKey)
    if (!hooks) {
      hooks = new Set()
      injectionsBySlot.set(slotKey, hooks)
    }
    const rec = { cb, activeCleanup: undefined }
    hooks.add(rec)
    if (declaredSlots.has(slotKey)) {
      rec.activeCleanup = cb()
    }
    return () => {
      hooks.delete(rec)
      rec.activeCleanup?.()
      rec.activeCleanup = undefined
    }
  }

  function subscribe(slotKey, fn) {
    let subs = listenersBySlot.get(slotKey)
    if (!subs) {
      subs = new Set()
      listenersBySlot.set(slotKey, subs)
    }
    subs.add(fn)
    return () => { subs.delete(fn) }
  }

  return {
    slots: {
      entries,
      entriesOfSlot,
      register,
      inject,
      subscribe,
      onEntryError,
      ...(exposeGetVersion ? { getVersion } : {}),
    },
    declare,
    collapse,
    abdicate,
    listenerCount(slotKey) { return listenersBySlot.get(slotKey)?.size ?? 0 },
  }
}

function createMockReact() {
  return {
    createElement(type, props) {
      return { type, props }
    },
    useMemo(factory) {
      return factory()
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
}

test('built dist/client.js wraps Markdown Document Preview via slots with priority shadowing, live toggles, collision/incompatibility guards, and clean disposal', async () => {
  const harness = createMockSlotsHarness()
  const mockReact = createMockReact()
  const BuiltinMarkdownBody = function BuiltinMarkdownBody(props) { return props }
  const CustomMarkdownViewer = function CustomMarkdownViewer(props) { return props }
  const remoteListeners = new Map()
  let serverConfig = { enabled: true, fixMarkdownDisplayMath: true }

  const { loaded } = loadBuiltClient({
    baseURI: 'http://127.0.0.1:3080/',
    window: { [BOOT_GLOBAL_NAME]: { enabled: true, fixMarkdownDisplayMath: true } },
    async fetch() {
      return {
        ok: true,
        async json() {
          return { ok: true, ns: DEFAULT_SETTINGS_NS, config: { ...serverConfig } }
        },
      }
    },
  })

  const plugin = loaded.factory((id) => {
    if (id === 'react') return mockReact
    throw new Error(`unexpected require(${id})`)
  })

  const cleanups = []
  plugin.apply({
    effect(fn) { cleanups.push(fn()) },
    inject(deps, cb) {
      if (deps.includes('slots')) {
        cb({
          slots: harness.slots,
          effect(fn) { cleanups.push(fn()) },
        })
      }
      if (deps.includes('remote')) {
        cb({
          remote: {
            $on(event, fn) {
              remoteListeners.set(event, fn)
              return () => { remoteListeners.delete(event) }
            },
          },
          effect(fn) { cleanups.push(fn()) },
        })
      }
    },
  })

  // Before Document Preview declares the slot: nothing registered.
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 0)

  // Declare slot without MarkdownBody yet: wrapper waits without leaving an orphan entry.
  harness.declare(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 0)

  // Builtin MarkdownBody registers at priority 0 -> wrapper immediately registers at priority -0.5
  // (strictly below standard third-party `-1` viewers, strictly above builtin `0`).
  let disposeBuiltin = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, locale: MARKDOWN_PREVIEW_LOCALE },
    BuiltinMarkdownBody,
  )
  let entries = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].options.priority, -0.5)
  assert.equal(entries[0].options.key, MARKDOWN_PREVIEW_KEY)
  assert.equal(entries[0].locale, MARKDOWN_PREVIEW_LOCALE)
  assert.equal(entries[1].component, BuiltinMarkdownBody)

  // Wrapper delegates normalized glued multi-line `$$` text when `eof: true`, while skipping
  // normalization during incremental pagination (`eof: false`) and keeping unchanged/non-text identity.
  const Wrapper = entries[0].component
  const streamingContent = {
    kind: 'text',
    text: '$$\\begin{aligned}\na &= b\n\\end{aligned}$$\nNext',
    pages: [],
    eof: false,
  }
  const streamingProps = { content: streamingContent, resourceAddress: 'file:///a.md', wrap: false }
  const elStreaming = Wrapper(streamingProps)
  assert.equal(elStreaming.type, BuiltinMarkdownBody)
  assert.strictEqual(elStreaming.props, streamingProps)

  const gluedContent = {
    kind: 'text',
    text: '$$\\begin{aligned}\na &= b\n\\end{aligned}$$\nNext',
    pages: [],
    eof: true,
  }
  const elFixed = Wrapper({ content: gluedContent, resourceAddress: 'file:///a.md', wrap: false })
  assert.equal(elFixed.type, BuiltinMarkdownBody)
  assert.equal(elFixed.props.content.text, '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\nNext')
  assert.equal(elFixed.props.resourceAddress, 'file:///a.md')

  const plainContent = { kind: 'text', text: '# Hello\n$$a = b$$\n', pages: [], eof: true }
  const plainProps = { content: plainContent, resourceAddress: 'file:///b.md' }
  const elUnchanged = Wrapper(plainProps)
  assert.equal(elUnchanged.type, BuiltinMarkdownBody)
  assert.strictEqual(elUnchanged.props, plainProps)

  const bytesContent = { kind: 'bytes', data: new Uint8Array([1, 2, 3]) }
  const bytesProps = { content: bytesContent }
  const elBytes = Wrapper(bytesProps)
  assert.strictEqual(elBytes.props, bytesProps)

  // Standard third-party Markdown viewer registering at `-1` AFTER wrapper loads:
  // zero duplicate-priority error and `-1` wins cleanly over wrapper (`-0.5`).
  const disposeLateMinusOne = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: -1 },
    CustomMarkdownViewer,
  )
  entries = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(entries[0].component, CustomMarkdownViewer)
  assert.equal(entries[0].options.priority, -1)
  assert.equal(entries[1].component, Wrapper)
  assert.equal(entries[1].options.priority, -0.5)
  assert.equal(entries[2].component, BuiltinMarkdownBody)
  // Wrapper still delegates strictly downward to BuiltinMarkdownBody, never upward to CustomMarkdownViewer.
  assert.equal(Wrapper(plainProps).type, BuiltinMarkdownBody)
  disposeLateMinusOne()

  // Live config toggle off -> immediately unregisters wrapper; toggle back on -> re-registers.
  serverConfig = { enabled: true, fixMarkdownDisplayMath: false }
  remoteListeners.get('settings/document-updated')(DEFAULT_SETTINGS_NS, 2)
  await new Promise(r => setTimeout(r, 170))
  entries = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].component, BuiltinMarkdownBody)

  // Third-party viewer at `-1` (even with custom `store`) already present before we re-enable:
  // wrapper MUST pick `-0.5` (strictly below `-1`), leaving the `-1` viewer as winner!
  const PeerViewer = function PeerViewer() { return null }
  const disposePeer = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: -1, store: {} },
    PeerViewer,
  )
  serverConfig = { enabled: true, fixMarkdownDisplayMath: true }
  remoteListeners.get('settings/document-updated')(DEFAULT_SETTINGS_NS, 3)
  await new Promise(r => setTimeout(r, 170))
  entries = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(entries[0].component, PeerViewer)
  assert.equal(entries[0].options.priority, -1)
  assert.equal(entries[1].component, Wrapper)
  assert.equal(entries[1].options.priority, -0.5)
  assert.equal(entries[2].component, BuiltinMarkdownBody)
  // When the `-1` viewer unloads, wrapper cleanly takes over as winner.
  disposePeer()
  entries = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(entries[0].component, Wrapper)

  // Builtin unload -> orphan wrapper automatically unregisters; HMR reload -> re-registers.
  disposeBuiltin()
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 0)

  // Incompatible delegates (custom `store`, `inject`, `children`, or foreign `locale`) -> refused cleanly.
  const disposeWithStore = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, locale: MARKDOWN_PREVIEW_LOCALE, store: {} },
    BuiltinMarkdownBody,
  )
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 1)
  assert.equal(isCompatibleMarkdownDelegate(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)[0]), false)
  disposeWithStore()

  const disposeWithChildren = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, locale: MARKDOWN_PREVIEW_LOCALE, children: { toolbar: {} } },
    BuiltinMarkdownBody,
  )
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 1)
  assert.equal(isCompatibleMarkdownDelegate(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)[0]), false)
  disposeWithChildren()

  disposeBuiltin = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, locale: MARKDOWN_PREVIEW_LOCALE },
    BuiltinMarkdownBody,
  )
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 2)

  // Plugin dispose cleans up slot registration and all subscriptions.
  for (const fn of cleanups) fn?.()
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 1)
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)[0].component, BuiltinMarkdownBody)
  assert.equal(harness.listenerCount(DOCUMENT_PREVIEW_SLOT_NAME), 0)
  disposeBuiltin()

  // Pure helper unit assertions: fractional priority stays strictly inside `(maxLower, target)`
  // and delegate lookup never wraps negative-priority peers even after `selfComponent`.
  assert.equal(pickShadowPriority([{ options: { key: MARKDOWN_PREVIEW_KEY, priority: 0 } }], 0), -0.5)
  assert.equal(pickShadowPriority([{ options: { key: MARKDOWN_PREVIEW_KEY, priority: -1 } }], 0), -0.5)
  assert.equal(pickShadowPriority([{ options: { key: MARKDOWN_PREVIEW_KEY, priority: -10 } }], 0), -0.5)
  assert.equal(pickShadowPriority([{ options: { key: MARKDOWN_PREVIEW_KEY, priority: -0.5 } }], 0), -0.25)
  assert.equal(
    pickShadowPriority([
      { options: { key: MARKDOWN_PREVIEW_KEY, priority: -0.5 } },
      { options: { key: MARKDOWN_PREVIEW_KEY, priority: -0.25 } },
    ], 0),
    -0.125,
  )
  assert.equal(
    findMarkdownDelegateEntry([
      { options: { key: MARKDOWN_PREVIEW_KEY, priority: -0.5 }, component: Wrapper },
      { options: { key: MARKDOWN_PREVIEW_KEY, priority: -0.25 }, component: CustomMarkdownViewer },
      { options: { key: MARKDOWN_PREVIEW_KEY, priority: 0 }, component: BuiltinMarkdownBody },
    ], Wrapper)?.component,
    BuiltinMarkdownBody,
  )
  assert.equal(findMarkdownDelegateEntry([], Wrapper), undefined)
})

test('built dist/client.js avoids slot registration flash on HMR when Host disables fixMarkdownDisplayMath or enabled', async () => {
  const harness = createMockSlotsHarness()
  const mockReact = createMockReact()
  const BuiltinMarkdownBody = function BuiltinMarkdownBody(props) { return props }
  harness.declare(DOCUMENT_PREVIEW_SLOT_NAME)
  harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, locale: MARKDOWN_PREVIEW_LOCALE },
    BuiltinMarkdownBody,
  )

  let resolveFetch
  const { loaded } = loadBuiltClient({
    baseURI: 'http://127.0.0.1:3080/',
    fetch() {
      return new Promise((r) => { resolveFetch = r })
    },
  })

  const plugin = loaded.factory(id => (id === 'react' ? mockReact : undefined))
  const cleanups = []
  plugin.apply({
    effect(fn) { cleanups.push(fn()) },
    inject(deps, cb) {
      if (deps.includes('slots')) {
        cb({ slots: harness.slots, effect(fn) { cleanups.push(fn()) } })
      }
    },
  })

  // Before Host config arrives: zero slot registration flash.
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 1)

  resolveFetch({
    ok: true,
    async json() {
      return { ok: true, config: { enabled: true, fixMarkdownDisplayMath: false } }
    },
  })
  await flushMicrotasks()
  assert.equal(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).length, 1)

  for (const fn of cleanups) fn?.()
})

test('built dist/client.js forwards locale conditionally, re-aligns priority dynamically, and skips abdicated entries', async () => {
  const harness = createMockSlotsHarness()
  const mockReact = createMockReact()
  const FallbackMarkdown = function FallbackMarkdown(props) { return props }
  const BuiltinMarkdown = function BuiltinMarkdown(props) { return props }
  const ThirdPartyQuarter = function ThirdPartyQuarter(props) { return props }

  harness.declare(DOCUMENT_PREVIEW_SLOT_NAME)
  // Low-priority delegate WITHOUT locale arrives first.
  const disposeFallback = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: 5 },
    FallbackMarkdown,
  )

  const { loaded } = loadBuiltClient({
    window: { [BOOT_GLOBAL_NAME]: { enabled: true, fixMarkdownDisplayMath: true } },
  })
  const plugin = loaded.factory(id => (id === 'react' ? mockReact : undefined))
  const cleanups = []
  plugin.apply({
    effect(fn) { cleanups.push(fn()) },
    inject(deps, cb) {
      if (deps.includes('slots')) {
        cb({ slots: harness.slots, effect(fn) { cleanups.push(fn()) } })
      }
    },
  })

  // 1. Conditional locale: omitted when delegate has no locale, priority sits at 4.5.
  let winners = harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(winners[0].options.priority, 4.5)
  assert.equal(winners[0].locale, undefined)

  // 2. Official Builtin(0, locale: documentMarkdown) registers later -> dynamically re-aligns
  // from 4.5 to -0.5 and adopts Builtin's locale namespace.
  const disposeBuiltin = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: 0, locale: MARKDOWN_PREVIEW_LOCALE },
    BuiltinMarkdown,
  )
  winners = harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(winners[0].options.priority, -0.5)
  assert.equal(winners[0].locale, MARKDOWN_PREVIEW_LOCALE)
  const Wrapper = winners[0].component

  // 3. Third-party viewer registers at -0.25 (between -0.5 and 0) -> wrapper yields to -0.125.
  const disposeQuarter = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: -0.25 },
    ThirdPartyQuarter,
  )
  winners = harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(winners[0].component, ThirdPartyQuarter)
  assert.deepEqual(
    harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).map(e => e.options.priority),
    [-0.25, -0.125, 0, 5],
  )
  disposeQuarter()

  // 4. Builtin(0) abdicates at runtime -> wrapper tightens from -0.125 to 4.5 (dropping stale
  // Builtin locale) and delegates to Fallback(5).
  const builtinEntry = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).find(e => e.component === BuiltinMarkdown)
  harness.abdicate(DOCUMENT_PREVIEW_SLOT_NAME, builtinEntry)
  winners = harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)
  assert.equal(winners[0].component, Wrapper)
  assert.equal(winners[0].options.priority, 4.5)
  assert.equal(winners[0].locale, undefined)
  const rendered = Wrapper({ content: { kind: 'text', eof: true, text: '$$\\begin{aligned}\na&=b\n\\end{aligned}$$' } })
  assert.equal(rendered.type, FallbackMarkdown)
  assert.equal(rendered.props.content.text, '$$\n\\begin{aligned}\na&=b\n\\end{aligned}\n$$')

  // 4b. Dispose abdicated Builtin(0), register Builtin2(0), then dispose Builtin2(0) ->
  // wrapper moves to -0.5 and then tightens back to 4.5.
  disposeBuiltin()
  const BuiltinMarkdown2 = function BuiltinMarkdown2(props) { return props }
  const disposeBuiltin2 = harness.slots.register(
    { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: 0, locale: MARKDOWN_PREVIEW_LOCALE },
    BuiltinMarkdown2,
  )
  assert.equal(harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)[0].options.priority, -0.5)
  disposeBuiltin2()
  assert.equal(harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)[0].options.priority, 4.5)
  assert.equal(harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)[0].locale, undefined)

  // 5. Wrapper itself abdicates -> retires cleanly without an infinite re-registration loop.
  const wrapperEntry = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).find(e => e.component === Wrapper)
  harness.abdicate(DOCUMENT_PREVIEW_SLOT_NAME, wrapperEntry)
  assert.equal(
    harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME).some(e => e.component === Wrapper),
    false,
  )
  assert.equal(harness.slots.entriesOfSlot(DOCUMENT_PREVIEW_SLOT_NAME)[0].component, FallbackMarkdown)

  for (const fn of cleanups) fn?.()
  disposeBuiltin()
  disposeFallback()
})

test('createMarkdownMathCompatWrapper triggers React 18 useSyncExternalStore re-render on abdication even when entries() array identity is unchanged', () => {
  for (const exposeGetVersion of [true, false]) {
    const harness = createMockSlotsHarness({ exposeGetVersion })
    harness.declare(DOCUMENT_PREVIEW_SLOT_NAME)
    const Builtin0 = function Builtin0(props) { return props }
    const Fallback5 = function Fallback5(props) { return props }
    const dispose0 = harness.slots.register(
      { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: 0 },
      Builtin0,
    )
    const dispose5 = harness.slots.register(
      { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: 5 },
      Fallback5,
    )

    // Faithful React 18 Object.is snapshot guard: only marks dirty when getSnapshot() changes.
    let subscribed = false
    let unsub = null
    let lastSnap = undefined
    let dirty = false
    const react18 = {
      createElement(type, props) { return { type, props } },
      useMemo(fn) { return fn() },
      useSyncExternalStore(subscribe, getSnapshot) {
        const snap = getSnapshot()
        if (!subscribed) {
          subscribed = true
          lastSnap = snap
          unsub = subscribe(() => {
            const next = getSnapshot()
            if (!Object.is(lastSnap, next)) {
              lastSnap = next
              dirty = true
            }
          })
        } else {
          lastSnap = snap
        }
        return snap
      },
    }

    const Wrapper = createMarkdownMathCompatWrapper(react18, harness.slots, () => true)
    const disposeW = harness.slots.register(
      { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: -0.5 },
      Wrapper,
    )

    const entriesBefore = harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
    const props = { content: { kind: 'text', eof: true, text: '$$\\begin{aligned}\na&=b\n\\end{aligned}$$' } }
    assert.equal(Wrapper(props).type, Builtin0)

    // Abdicate Builtin0 without replacing entries() array reference (exact SlotCore behavior).
    const builtinEntry = entriesBefore.find(e => e.component === Builtin0)
    harness.abdicate(DOCUMENT_PREVIEW_SLOT_NAME, builtinEntry)
    assert.strictEqual(harness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME), entriesBefore)
    assert.equal(dirty, true, `expected uSES dirty on abdicate (exposeGetVersion=${exposeGetVersion})`)

    dirty = false
    const nextEl = Wrapper(props)
    assert.equal(nextEl.type, Fallback5)
    assert.equal(nextEl.props.content.text, '$$\n\\begin{aligned}\na&=b\n\\end{aligned}\n$$')

    // Abdicate Fallback5 as well -> triggers re-render again and renders null.
    const fallbackEntry = entriesBefore.find(e => e.component === Fallback5)
    harness.abdicate(DOCUMENT_PREVIEW_SLOT_NAME, fallbackEntry)
    assert.equal(dirty, true)
    assert.equal(Wrapper(props), null)

    unsub?.()
    disposeW()
    dispose5()
    dispose0()
  }
})

test('client-entry preserves DEFAULT_CONFIG fallback when in-flight HMR initial fetch is interrupted by scheduleRefresh and the retry fails', async () => {
  for (const secondFailureMode of ['http500', 'network']) {
    let fetchCalls = 0
    let firstAborted = false
    let resolveFirst
    const fetchMock = (_url, init) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve
          init?.signal?.addEventListener('abort', () => {
            firstAborted = true
          })
        })
      }
      if (secondFailureMode === 'http500') {
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ ok: false }) })
      }
      return Promise.reject(new Error('network down'))
    }

    const slotsHarness = createMockSlotsHarness()
    slotsHarness.declare(DOCUMENT_PREVIEW_SLOT_NAME)
    const BuiltinMarkdown = function BuiltinMarkdown(props) { return props }
    const disposeBuiltin = slotsHarness.slots.register(
      { name: DOCUMENT_PREVIEW_SLOT_NAME, key: MARKDOWN_PREVIEW_KEY, priority: 0 },
      BuiltinMarkdown,
    )
    const fakeReact = {
      createElement(type, props) { return { type, props } },
      useMemo(fn) { return fn() },
      useSyncExternalStore(_sub, getSnap) { return getSnap() },
    }

    const { loaded, headChildren } = loadBuiltClient({
      fetch: fetchMock,
    })

    let resetHandler
    let docUpdatedHandler
    const cleanups = []
    const ctx = {
      effect(fn) {
        cleanups.push(fn())
      },
      inject(deps, cb) {
        if (deps.includes('slots')) {
          cb({ slots: slotsHarness.slots, effect(fn) { cleanups.push(fn()) } })
        }
        if (deps.includes('remote')) {
          cb({
            connection: { generation: { getSnapshot: () => ({ id: 1 }) } },
            remote: {
              $on(evt, fn) {
                if (evt === 'settings/document-updated') docUpdatedHandler = fn
                return () => {}
              },
            },
            on(evt, fn) {
              if (evt === 'connection/reset') resetHandler = fn
              return () => {}
            },
            effect(fn) { cleanups.push(fn()) },
          })
        }
      },
    }

    const plugin = loaded.factory((id) => (id === 'react' ? fakeReact : undefined))
    plugin.apply(ctx)
    assert.equal(fetchCalls, 1)
    // No pre-fetch default flash while initial HMR fetch is in flight.
    assert.equal(headChildren[0].textContent, '')

    // Interrupt the in-flight HMR initial fetch with connection/reset (genId=1)
    // and settings/document-updated before it resolves.
    resetHandler()
    docUpdatedHandler('chat-render-opt')
    await new Promise(r => setTimeout(r, 170))
    await flushMicrotasks()

    assert.equal(firstAborted, true, `expected first fetch aborted (${secondFailureMode})`)
    assert.equal(fetchCalls, 2)
    // Because the plugin has still never applied any config, the failed replacement
    // fetch MUST preserve fallbackToDefault and apply DEFAULT_CONFIG.
    assert.match(headChildren[0].textContent, /content-visibility:\s*auto/)
    const wrapperEntry = slotsHarness.slots.entries(DOCUMENT_PREVIEW_SLOT_NAME)
      .find(e => e.component !== BuiltinMarkdown)
    assert.ok(wrapperEntry, `expected markdown math wrapper registered (${secondFailureMode})`)
    const rendered = wrapperEntry.component({
      content: { kind: 'text', eof: true, text: '$$\\begin{aligned}\na&=b\n\\end{aligned}$$' },
    })
    assert.equal(rendered.props.content.text, '$$\n\\begin{aligned}\na&=b\n\\end{aligned}\n$$')

    // Late resolution of aborted first fetch must be ignored.
    resolveFirst?.({ ok: true, json: async () => ({ ok: true, config: { enabled: false } }) })
    await flushMicrotasks()
    assert.match(headChildren[0].textContent, /content-visibility:\s*auto/)

    for (const fn of cleanups) fn?.()
    disposeBuiltin()
  }

  // Contrast: once an authoritative Host config (`enabled: false`) HAS been applied,
  // a later failed scheduleRefresh MUST NOT overwrite it with DEFAULT_CONFIG.
  let callNum = 0
  const { loaded, headChildren } = loadBuiltClient({
    fetch: () => {
      callNum += 1
      if (callNum === 1) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ ok: true, ns: 'chat-render-opt', config: { enabled: false } }),
        })
      }
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ ok: false }) })
    },
  })
  let docUpdated
  const cleanups = []
  const plugin2 = loaded.factory()
  plugin2.apply({
    effect(fn) { cleanups.push(fn()) },
    inject(deps, cb) {
      if (deps.includes('remote')) {
        cb({
          remote: { $on(evt, fn) { if (evt === 'settings/document-updated') docUpdated = fn; return () => {} } },
          on() { return () => {} },
          effect(fn) { cleanups.push(fn()) },
        })
      }
    },
  })
  await flushMicrotasks()
  assert.equal(callNum, 1)
  assert.equal(headChildren[0].textContent, '')

  docUpdated('chat-render-opt')
  await new Promise(r => setTimeout(r, 170))
  await flushMicrotasks()
  assert.equal(callNum, 2)
  assert.equal(headChildren[0].textContent, '')
  for (const fn of cleanups) fn?.()
})

test('normalizeMarkdownDisplayMath handles trailing NBSP / CJK full-width space symmetrically on opening and closing lines', () => {
  // Valid opening `$$\u3000` + standalone ASCII close `$$`: already valid in micromark, stay untouched.
  const validOpenFw = '$$\u3000\na = b\n$$\n\n## Next\n'
  assert.equal(normalizeMarkdownDisplayMath(validOpenFw), validOpenFw)

  // Standalone closing `$$\u3000` / `$$\u00A0` breaks micromark and swallows following document: trim non-ASCII ws.
  assert.equal(
    normalizeMarkdownDisplayMath('$$\na = b\n$$\u3000\n\n## Next\n'),
    '$$\na = b\n$$\n\n## Next\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('$$\na = b\n$$\u00A0\n\n## Next\n'),
    '$$\na = b\n$$\n\n## Next\n',
  )

  // Glued closing with trailing CJK full-width space or NBSP splits cleanly.
  assert.equal(
    normalizeMarkdownDisplayMath('$$\\begin{aligned}\na &= b\n\\end{aligned}$$\u3000\n\n## Next\n'),
    '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n\n## Next\n',
  )
  assert.equal(
    normalizeMarkdownDisplayMath('$$\\begin{aligned}\na &= b\n\\end{aligned}$$\u00A0\n\n## Next\n'),
    '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n\n## Next\n',
  )

  // ASCII trailing spaces/tabs on standalone close stay untouched.
  const asciiTrailing = '$$\na = b\n$$   \t\n'
  assert.equal(normalizeMarkdownDisplayMath(asciiTrailing), asciiTrailing)

  // Single-line `$$a = b$$\u3000` is a paragraph in micromark (`inParagraph = true`),
  // so a following 4-space indented line is a lazy paragraph continuation rather than a code block.
  const singleLineFwBeforeSetext = '$$a = b$$\u3000\n-\n\n    $$\\begin{aligned}\n    a &= b\n    \\end{aligned}$$\n'
  assert.equal(normalizeMarkdownDisplayMath(singleLineFwBeforeSetext), singleLineFwBeforeSetext)
})
