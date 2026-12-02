import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildClientBundle } from './build-client.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const targetDirs = ['src', 'test', 'scripts']

/** @param {string} dir */
function collectJsFiles(dir) {
  /** @type {string[]} */
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectJsFiles(full))
    } else if (entry.isFile() && /\.(?:m?js|cjs)$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

const files = targetDirs
  .flatMap(dir => collectJsFiles(join(rootDir, dir)))
  .sort()

const builtClient = join(rootDir, 'dist', 'client.js')
if (!existsSync(builtClient)) {
  console.error('dist/client.js is missing. Run "npm run build" first.')
  process.exit(1)
}
files.push(builtClient)

const expectedClient = buildClientBundle(rootDir)
const actualClient = readFileSync(builtClient, 'utf8')
if (actualClient !== expectedClient) {
  console.error('dist/client.js is out of sync with src/*. Run "npm run build" to refresh it.')
  process.exit(1)
}

if (files.length === 0) {
  console.error('No JavaScript files found to syntax-check.')
  process.exit(1)
}

for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
}

console.log(`Syntax and bundle freshness check passed (${files.length} files): ${files.map(f => relative(rootDir, f)).join(', ')}`)
