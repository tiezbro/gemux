// Keep the development manifest private. Only a fresh, explicit allowlist
// leaves the checkout, never old dist chunks or gitignored working files.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants as zlib, gzipSync, gunzipSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { emitDeclarations } from './declarations.mjs'
import { checkFiles, publicFiles } from './package-files.mjs'

const root = realpathSync('.')
const release = join(root, 'release')
mkdirSync(release, { recursive: true })
assert(lstatSync(release).isDirectory(), 'Invalid release directory')
const stage = mkdtempSync(join(release, 'stage-'))
try {
  const { name, version, description, license, homepage, repository, bugs, dependencies, engines } =
    JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(name, '@tiezbro/gemux')
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const manifest = {
    name, version, description, license, homepage, repository, bugs,
    type: 'module',
    bin: { gemux: 'dist/cli.js' },
    main: './dist/index.js',
    types: './dist/types/index.d.ts',
    exports: {
      '.': { types: './dist/types/index.d.ts', import: './dist/index.js' },
      './pi': './examples/pi/gemux.js',
      './omp': './examples/omp/gemux.js',
      './package.json': './package.json',
      './gemux.example.yaml': './gemux.example.yaml',
    },
    engines: { node: engines.node },
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
    dependencies,
  }
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const file of publicFiles) {
    assert(lstatSync(file).isFile() && realpathSync(file) === join(root, file), 'Expected a regular public asset')
    const target = join(stage, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file, target)
  }
  execFileSync(process.execPath, ['scripts/build.mjs', join(stage, 'dist')], { stdio: 'inherit' })
  emitDeclarations(root, join(stage, 'dist', 'types'))
  // The invoking user's umask and checkout permissions must not affect the tarball.
  const bin = join(stage, 'dist', 'cli.js')
  for (const file of readdirSync(stage, { recursive: true, withFileTypes: true })) {
    if (file.isDirectory()) continue
    assert(file.isFile(), 'Only regular files can be packaged')
    const path = join(file.parentPath, file.name)
    chmodSync(path, path === bin ? 0o755 : 0o644)
  }
  const [archive] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts'], {
    cwd: stage, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }))
  assert.equal(archive.filename, 'tiezbro-gemux-' + version + '.tgz')
  checkFiles(archive.files.map(file => file.path))
  const asset = 'gemux-' + version + '.tgz'
  // npm packs the same tar on both targets, but zlib stamps the host OS
  // and some Node builds choose different deflate matches. Normalize both.
  const candidate = join(stage, archive.filename)
  const tar = gunzipSync(readFileSync(candidate))
  const packed = gzipSync(tar, { level: 9, strategy: zlib.Z_RLE })
  packed[9] = 255 // RFC 1952 "unknown" OS, independent of the build host
  assert(gunzipSync(packed).equals(tar))
  writeFileSync(candidate, packed)
  renameSync(candidate, join(release, asset))
  console.log('release/' + asset, 'sha512-' + createHash('sha512').update(packed).digest('base64'))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
