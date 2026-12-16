import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'

function fixture() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'gemux host package-')))
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }))
  const output = join(temp, 'out')
  mkdirSync(output)
  const name = 'node-v24.0.0-' + process.platform + '-' + process.arch
  const archive = join(temp, name + '.tar.gz')
  const run = (sha256: string, source = archive) => spawnSync(process.execPath, [
    'scripts/host-package.mjs', '--output-dir', output, '--node-archive', source, '--node-sha256', sha256,
  ], { encoding: 'utf8', timeout: 15_000 })
  return { temp, name, archive, output, run }
}

test('packaging requires the native official Node archive and its independent digest before extraction', () => {
  const f = fixture()
  writeFileSync(f.archive, 'wrong contents')
  const mismatch = f.run('a'.repeat(64))
  expect(mismatch.status).toBe(1)
  expect(mismatch.stderr).toContain('NODE_DIGEST_MISMATCH')
  const local = f.run('b'.repeat(64), process.execPath)
  expect(local.stderr).toContain('INVALID_NODE_ARCHIVE')
  expect(f.run('a'.repeat(64),join(f.temp,'node-v24.0.0-unsupported-x64.tar.gz')).stderr).toContain('INVALID_NODE_ARCHIVE')
  expect(readdirSync(f.output)).toEqual([])
})

test('an executable script renamed as a runtime is rejected without invoking it', () => {
  const f = fixture()
  const node = join(f.temp, f.name)
  mkdirSync(join(node, 'bin'), { recursive:true })
  writeFileSync(join(node, 'bin/node'), '#!/bin/sh\nexit 76\n', { mode:0o755 })
  writeFileSync(join(node, 'LICENSE'), 'fixture')
  execFileSync('tar', ['-czf', f.archive, f.name + '/bin/node', f.name + '/LICENSE'], { cwd:f.temp })
  const sha = createHash('sha256').update(readFileSync(f.archive)).digest('hex')
  expect(f.run(sha).stderr).toContain('INVALID_NODE_BINARY')
  expect(readdirSync(f.output)).toEqual([])
})

test('standalone Host bundle exposes only the browser-side library and includes its third-party notices', async () => {
  const { stageHost } = await import(new URL('../scripts/host-package.mjs', import.meta.url).href)
  const f = fixture()
  const paths:string[] = await stageHost(f.output)
  expect(paths).toContain('LICENSE')
  expect(paths).toContain('NOTICE')
  expect(paths).toContain('licenses/zod/LICENSE')
  expect(paths).toContain('bin/gemux-host')
  expect(paths).toContain('bin/gemux-host-service')
  expect(paths).toContain('bin/gemux-host-connector')
  expect(paths.some(s => s.includes('node_modules') || s.includes('cli.js') || s.includes('user-service'))).toBe(false)
  const exports = JSON.parse(execFileSync(process.execPath,
    ['--input-type=module', '-e', 'console.log(JSON.stringify(Object.keys(await import("./dist/index.js"))))'],
    { cwd:f.output, env:{ HOME:f.temp, PATH:'' }, encoding:'utf8' }))
  expect(exports).toEqual(expect.arrayContaining(['BridgeClient','runGeminiHost','privateHosts']))
  expect(exports).not.toContain('startDaemon')

  // Exercise relative paths only. A local test shim must never be packaged as a runtime.
  mkdirSync(join(f.output, 'node/bin'), { recursive:true })
  symlinkSync(process.execPath, join(f.output, 'node/bin/node'))
  const help = (tool:string) => execFileSync(join(f.output, 'bin', tool), ['--help'], {
    cwd:f.temp, encoding:'utf8', env:{ PATH:'', HOME:f.temp },
  })
  expect(help('gemux-host')).toContain('--setup')
  expect(help('gemux-host')).toContain('--install-service')
  expect(help('gemux-host-service')).toContain('restart')
  expect(help('gemux-host-connector')).toContain('--key')
})
