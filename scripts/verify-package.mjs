// Verify exactly the archive that will be published. Never execute pack/install hooks.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkFiles, webFiles } from './package-files.mjs'

const project = JSON.parse(readFileSync('package.json', 'utf8'))
const tarball = resolve('release', 'gemux-' + project.version + '.tgz')
const prefix = mkdtempSync(join(tmpdir(), 'gemux-installed-'))

try {
  const files = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
    .trim().split('\n').map(path => {
      assert(path.startsWith('package/') && !path.includes('..') && !path.includes('\\'), 'Unexpected tar path')
      return path.slice('package/'.length)
    })
  assert.equal(new Set(files).size, files.length, 'Repeated path in npm archive')
  checkFiles(files)
  const published = JSON.parse(execFileSync('tar', ['-xOzf', tarball, 'package/package.json'], { encoding: 'utf8' }))
  assert.equal(published.name, '@tiezbro/gemux')
  assert.equal(published.name, project.name)
  assert.equal(published.version, project.version)
  assert.equal(published.license, 'GPL-3.0-only')
  assert.equal(published.type, 'module')
  assert.equal(published.bin.gemux, 'dist/cli.js')
  assert.deepEqual(published.dependencies, project.dependencies)
  assert(!published.private && !published.scripts && !published.devDependencies)
  const env = { PATH: process.env.PATH, HOME: prefix, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const run = (file, args) => execFileSync(file, args, {
    cwd: prefix, env, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'inherit'],
  })
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', tarball])
  const installed = join(prefix, 'node_modules', '@tiezbro', 'gemux')
  for (const [name, source] of Object.entries(webFiles)) {
    const served = join(installed, 'dist', 'web', name)
    assert(readFileSync(served).equals(readFileSync(source)), 'Unexpected web asset: ' + name)
    if (name.endsWith('.js')) run(process.execPath, ['--check', served])
  }
  for (const file of ['ego-host.mjs', 'ego-worker.mjs', 'user-service.mjs', 'host-service.mjs', 'host-pair.mjs', 'host-connector.mjs']) {
    run(process.execPath, ['--check', join(installed, 'scripts', file)])
  }
  for (const file of ['omp/gemux.js', 'hermes/__init__.py', 'hermes/plugin.yaml', 'hermes/north.mjs']) {
    const shipped = join(installed, 'examples', file)
    assert(readFileSync(shipped).equals(readFileSync(join('examples', file))), 'Unexpected adapter: ' + file)
    if (file.endsWith('.mjs')) run(process.execPath, ['--check', shipped])
  }
  const gemux = join(prefix, 'node_modules', '.bin', 'gemux')
  assert.equal(run(gemux, ['--version']).trim(), project.version)
  assert.match(run(gemux, ['--help']), /--self-test/)
  for (const option of ['--report', '--setup', '--network-plan', '--network-apply', '--approve-setup']) {
    assert(run(gemux, ['--help']).includes(option))
  }
  assert.match(run(process.execPath, [join(installed, 'scripts/host-connector.mjs'), '--help']), /--key/)
  assert.match(run(process.execPath, [join(installed, 'scripts/ego-host.mjs'), '--help']), /--resume-pair/)
  assert.match(run(process.execPath, [join(installed, 'scripts/host-service.mjs'), '--help']), /--remote/)
  const flags = isBuiltin('node:sqlite') ? [] : ['--experimental-sqlite']
  run(process.execPath, [...flags, '--input-type=module', '-e',
    "import assert from 'node:assert/strict';import { startDaemon, registerPi } from '@tiezbro/gemux';import pi from '@tiezbro/gemux/pi';" +
    "import omp, { registerOmp } from '@tiezbro/gemux/omp';" +
    "for (const entry of [startDaemon, registerPi, pi, omp, registerOmp]) assert.equal(typeof entry, 'function')"])
  const result = run(gemux, ['--self-test'])
  assert.match(result, /Read-only delegation passed over both MCP endpoints. SQLite WAL integrity verified./)
  console.log(result.trim())
  console.log('Verified npm package, ESM imports, Pi adapter and CLI', project.name + '@' + project.version)
} finally {
  rmSync(prefix, { recursive: true, force: true })
}
