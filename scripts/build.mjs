import assert from 'node:assert/strict'
import { copyFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { webFiles } from './package-files.mjs'

const outdir = process.argv[2] ?? 'dist'
await build({
  entryPoints: { cli: 'scripts/cli.mjs', index: 'src/index.ts' },
  bundle: true, splitting: true, platform: 'node', format: 'esm',
  target: 'node22.5', packages: 'external', outdir,
})

// Only stage the shipped UI. Never recursively copy a development directory.
const target = join(outdir, 'web')
mkdirSync(target, { recursive: true })
assert(lstatSync(target).isDirectory())
for (const [name, source] of Object.entries(webFiles)) {
  const destination = join(target, name)
  assert(lstatSync(source).isFile() && realpathSync(source) === resolve(source))
  const old = lstatSync(destination, { throwIfNoEntry: false })
  assert(!old || (old.isFile() && old.nlink === 1))
  copyFileSync(source, destination)
}
