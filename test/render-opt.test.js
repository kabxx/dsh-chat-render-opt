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
  // Must NOT drag dsh-client-ui-chat into stage-1 prefetch via dsh.client.inject.
  assert.equal(pkg.dsh?.client?.inject, undefined)
  assert.equal(pkg.dsh?.client?.immediately, true)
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
    optimizeBtwThreads: true, // unknown legacy field ignored
  }), {
    enabled: false,
    mode: 'balanced',
    responseIntrinsicHeightPx: 1200,
    blockIntrinsicHeightPx: 72,
    hideKatexMathml: true,
  })

  assert.deepEqual(normalizeConfig({
    enabled: 'yes',
    mode: 'aggressive',
    responseIntrinsicHeightPx: 50,
    blockIntrinsicHeightPx: 99999,
    hideKatexMathml: 1,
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
  const volatileConfig = {
    enabled: { get: () => true },
    mode: { get: () => liveMode },
    responseIntrinsicHeightPx: { get: () => 800 },
    blockIntrinsicHeightPx: { get: () => 56 },
    hideKatexMathml: { get: () => liveMathml },
  }

  applyHost(ctx, volatileConfig)

  const freshTable = []
  for (const fn of indexListeners) fn(freshTable)
  assert.equal(freshTable.length, 1)
  assert.equal(freshTable[0].kind, 'global')
  assert.equal(freshTable[0].name, BOOT_GLOBAL_NAME)
  assert.equal(freshTable[0].value.mode, 'block-only')
  assert.equal(freshTable[0].value.settingsNs, 'custom-render-opt')

  // Mutate volatile refs in place (as Cordis does without restarting fiber).
  liveMode = 'balanced'
  liveMathml = true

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
