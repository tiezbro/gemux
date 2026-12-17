import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, type TestContext } from 'vitest'

const { runtimeFiles, pack, inspect } = await import(new URL('../scripts/portable.mjs', import.meta.url).href)

test('both published guides include the V3 console screenshots and resolve local links in the package', async () => {
  const { publicFiles } = await import(new URL('../scripts/package-files.mjs', import.meta.url).href)
  const files = new Set(['package.json', ...publicFiles])
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  for (const guide of ['README.md', 'README.zh-CN.md']) {
    const text = readFileSync(guide, 'utf8')
    expect(text).toContain('npm install --global @tiezbro/gemux@' + version)
    expect(text).toContain('releases/tag/v' + version)
    expect(text).toContain('gemini.google.com')
    expect(text).toContain('Auto Tab Discard')
    for (const view of ['overview', 'connections', 'timeline', 'handoff', 'model', 'checks', 'preferences',
      'delegation-default', 'wizard', 'network', 'pair', 'connector', 'approve', 'report', 'diagnostics', 'verification', 'login']) {
      expect(text).toContain('./assets/readme/' + view + (guide === 'README.md' ? '.en.png' : '.png'))
    }
    for (const [, path] of text.matchAll(/(?:\]\(|(?:src|href)=")\.\/([^\s#")]+)/g)) {
      expect(files.has(path), guide + ' links to missing package file ' + path).toBe(true)
    }
  }
})

test('a deployable release always carries both native host adapters and no local configuration', async () => {
  const { publicFiles, checkFiles, webFiles } = await import(new URL('../scripts/package-files.mjs', import.meta.url).href)
  const installed = [
    'package.json', 'dist/cli.js', 'dist/index.js', 'dist/types/index.d.ts',
    ...Object.keys(webFiles).map(path => 'dist/web/' + path), ...publicFiles,
  ]
  for (const file of ['examples/omp/gemux.js', 'examples/hermes/plugin.yaml',
    'examples/hermes/__init__.py', 'examples/hermes/north.mjs']) {
    expect(installed).toContain(file)
    expect(() => checkFiles(installed.filter(f => f !== file))).toThrow('Missing required files')
  }
  expect(() => checkFiles([...installed, 'examples/hermes/.env'])).toThrow('Unexpected file')
  expect(() => checkFiles(installed)).not.toThrow()
})

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'gemux-portable-'))
  t.onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const put = (name: string, text = 'synthetic') => {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  const dependencies = { app: '1.0.0', lib: '2.0.0' }
  const resolution = { integrity: 'sha512-' + Buffer.alloc(64).toString('base64') }
  const lock = {
    importers: { '.': { dependencies: {
      app: { specifier: '1.0.0', version: '1.0.0' }, lib: { specifier: '2.0.0', version: '2.0.0' },
    } } },
    packages: { 'app@1.0.0': { resolution }, 'lib@1.0.0': { resolution }, 'lib@2.0.0': { resolution } },
    snapshots: { 'app@1.0.0': { dependencies: { lib: '1.0.0' } }, 'lib@1.0.0': {}, 'lib@2.0.0': {} },
  }
  for (const [path, name, version] of [
    ['app', 'app', '1.0.0'], ['app/node_modules/lib', 'lib', '1.0.0'], ['lib', 'lib', '2.0.0'],
  ]) {
    put('node_modules/' + path + '/package.json', JSON.stringify({ name, version }))
    put('node_modules/' + path + '/LICENSE')
    put('node_modules/' + path + '/index.js')
  }
  return { dir, put, lock, dependencies }
}

test('selects the exact locked production graph, including nested versions and licenses', t => {
  const { dir, put, lock, dependencies } = fixture(t)
  for (const file of ['.env', 'node_modules/.modules.yaml', 'node_modules/app/.npmrc',
    'node_modules/app/node_modules/other/index.js', 'node_modules/dev/index.js']) put(file)
  expect(runtimeFiles(dir, lock, dependencies)).toEqual(['app', 'app/node_modules/lib', 'lib']
    .flatMap(name => ['LICENSE', 'index.js', 'package.json'].map(file => 'node_modules/' + name + '/' + file)).sort())
})

test.for(['credentials.env', 'session.db', 'gemux.yaml', 'id_ed25519', 'private.pem', 'native.node', 'cache/token.json'])(
  'refuses non-distributable dependency material %s', (file, t) => {
    const { dir, put, lock, dependencies } = fixture(t)
    put('node_modules/app/' + file)
    expect(() => runtimeFiles(dir, lock, dependencies)).toThrow('Unexpected runtime file')
  },
)

test('refuses linked files, missing licenses, and a wrong nested dependency version', t => {
  const { dir, put, lock, dependencies } = fixture(t)
  const select = () => runtimeFiles(dir, lock, dependencies)
  const link = join(dir, 'node_modules/app/linked.js')
  symlinkSync('index.js', link)
  expect(select).toThrow('Unexpected dependency link')
  rmSync(link)
  rmSync(join(dir, 'node_modules/app/LICENSE'))
  expect(select).toThrow('Missing dependency license')
  put('node_modules/app/LICENSE')
  rmSync(join(dir, 'node_modules/app/node_modules/lib'), { recursive: true })
  expect(select).toThrow('Dependency version mismatch')
})

test('does not follow a hard link or accept a different direct pin hidden behind a matching specifier', t => {
  const { dir, put, lock, dependencies } = fixture(t)
  const select = () => runtimeFiles(dir, lock, dependencies)
  put('local.js')
  const link = join(dir, 'node_modules/app/local.js')
  linkSync(join(dir, 'local.js'), link)
  expect(select).toThrow('Unexpected dependency link')
  rmSync(link)
  lock.importers['.'].dependencies.lib.version = '1.0.0'
  put('node_modules/lib/package.json', JSON.stringify({ name: 'lib', version: '1.0.0' }))
  expect(select).toThrow('Direct dependency pin mismatch')
})

test('packs only named files reproducibly and rejects a linked archive before extraction', t => {
  const { dir, put } = fixture(t)
  const archive = join(dir, 'bundle.tar.gz')
  put('release/dist/cli.js')
  put('release/LICENSE')
  put('release/.env')
  const files = ['release/dist/cli.js', 'release/LICENSE']
  pack(dir, files, archive)
  const original = readFileSync(archive)
  expect(inspect(archive, 'release')).toEqual(['LICENSE', 'dist/cli.js'])
  utimesSync(join(dir, files[0]), 1000, 1000)
  pack(dir, [...files].reverse(), archive)
  expect(readFileSync(archive)).toEqual(original)
  symlinkSync('../LICENSE', join(dir, 'release/dist/link'))
  execFileSync('tar', ['-czf', archive, 'release/dist/link'], { cwd: dir, env: { PATH: process.env.PATH, COPYFILE_DISABLE: '1' } })
  expect(() => inspect(archive, 'release')).toThrow('Unexpected archive entry')
})
