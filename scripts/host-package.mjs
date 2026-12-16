// Offline native build. Supply the checksum from Node's signed SHASUMS256.txt.
// Neither the build nor verification downloads anything or contacts a service.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { inspect, pack } from './portable.mjs'

const root = dirname(import.meta.dirname)
const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const target = process.platform + '-' + process.arch
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const regular = file => assert(lstatSync(file).isFile(), 'REGULAR_FILE_REQUIRED')
function runtimeInput(input, digest, temp) {
  const match = /^node-(v(\d+)\.(\d+)\.\d+)-(darwin|linux)-(arm64|x64)\.tar\.(gz|xz)$/.exec(basename(input))
  assert(match && match[4] + '-' + match[5] === target, 'INVALID_NODE_ARCHIVE')
  const [, version, major, minor] = match
  assert(+major > 22 || (+major === 22 && +minor >= 5), 'UNSUPPORTED_NODE_VERSION')
  assert(/^[a-f0-9]{64}$/.test(digest), 'INVALID_NODE_DIGEST')
  regular(input)
  const archive = join(temp, basename(input))
  copyFileSync(input, archive)
  assert(sha(archive) === digest, 'NODE_DIGEST_MISMATCH')
  return { archive, version, digest, prefix:'node-' + version + '-' + target }
}

async function main() {
  const { values } = parseArgs({ options: {
    verify: { type:'boolean' }, 'output-dir': { type:'string' }, 'node-archive': { type:'string' }, 'node-sha256': { type:'string' },
  } })
  assert(values['node-archive'] && values['node-sha256'] && values['output-dir'], 'HOST_INPUTS_REQUIRED')
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'gemux-host-package-')))
  try {
    const runtime = runtimeInput(values['node-archive'], values['node-sha256'], temp)
    await generate(runtime, temp, resolve(values['output-dir']), !!values.verify)
  } finally { rmSync(temp, { recursive:true, force:true }) }
}

if (process.argv[1] && process.argv[1] !== '-' && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(/^[A-Z_]+$/.test(error.message) ? error.message : 'HOST_PACKAGING_FAILED')
    process.exitCode = 1
  })
}

function command(file, args, options = {}) {
  return execFileSync(file, args, {
    timeout:60_000, maxBuffer:192 * 1024 * 1024, stdio:'pipe',
    env:{ PATH:'/usr/bin:/bin', LC_ALL:'C', COPYFILE_DISABLE:'1' }, ...options,
  })
}

function stageNode(dir, { archive, prefix }) {
  const members = ['bin/node','LICENSE'].map(path => prefix + '/' + path)
  // Never extract an upstream path on disk. Ignore npm, headers, links, man pages, etc.
  const list = command('tar', ['-tvf', archive, ...members], {encoding:'utf8'}).trimEnd().split('\n')
  assert(list.length === 2 && list.every(line => line.startsWith('-')), 'INVALID_NODE_MEMBERS')
  const [data, license] = members.map(path => command('tar', ['-xOf', archive, path]))
  const mac = process.platform === 'darwin'
  const arm = process.arch === 'arm64'
  assert(data.length >= 64 && (mac
    ? data.readUInt32LE(0) === 0xfeedfacf && data.readUInt32LE(4) === (arm ? 0x100000c : 0x1000007)
    : data.readUInt32BE(0) === 0x7f454c46 && data.readUInt16LE(18) === (arm ? 183 : 62)), 'INVALID_NODE_BINARY')
  assert(license.toString('utf8').includes('Node.js'), 'MISSING_NODE_LICENSE')
  const node = join(dir, 'node/bin/node')
  mkdirSync(dirname(node), { recursive:true })
  writeFileSync(node, data, {mode:0o755,flag:'wx'})
  writeFileSync(join(dir, 'node/LICENSE'), license, {flag:'wx'})
  if (mac) {
    const dylibs = command('/usr/bin/otool', ['-L', node], {encoding:'utf8'}).trimEnd().split('\n').slice(1)
    assert(dylibs.length && dylibs.every(line => /^\s*\/(?:usr\/lib|System\/Library)\//.test(line)), 'NON_PORTABLE_NODE')
  } else {
    const info = command('readelf', ['-d', node], { encoding:'utf8' })
    assert(!/\((?:RPATH|RUNPATH)\)/.test(info) && info.split('\n').filter(line => line.includes('(NEEDED)'))
      .every(line => /\[(?:ld-linux-(?:x86-64|aarch64)|lib(?:pthread|atomic|m|c|dl|rt|gcc_s|stdc\+\+))\.so(?:\.\d+)*\]/.test(line)),
    'NON_PORTABLE_NODE')
  }
  return ['node/bin/node', 'node/LICENSE']
}

export async function stageHost(dir) {
  const files = []
  function add(path, data, mode = 0o644) {
    const file = join(dir,path)
    mkdirSync(dirname(file), {recursive:true})
    writeFileSync(file, data, { flag:'wx', mode })
    files.push(path)
  }
  for (const path of ['LICENSE', 'NOTICE', 'scripts/ego-host.mjs', 'scripts/ego-worker.mjs',
    'scripts/host-service.mjs', 'scripts/host-pair.mjs', 'scripts/host-connector.mjs']) {
    const file = join(root, path)
    regular(file)
    assert(realpathSync(file) === file, 'UNEXPECTED_LINK')
    add(path, readFileSync(file))
  }
  const { version, license } = project
  assert(/^\d+\.\d+\.\d+$/.test(version) && license === 'GPL-3.0-only', 'INVALID_MANIFEST')
  add('package.json', JSON.stringify({name:'gemux-host', type:'module', version, license, private:true}) + '\n')
  for (const [name, script] of [
    ['gemux-host','ego-host.mjs'], ['gemux-host-service','host-service.mjs'], ['gemux-host-connector','host-connector.mjs'],
  ]) {
    add('bin/' + name, [
      '#!/bin/sh', 'set -eu', 'root=$(CDPATH= cd -P -- "${0%/*}/.." && pwd -P)',
      'exec "$root/node/bin/node" "$root/scripts/' + script + '" "$@"', '',
    ].join('\n'), 0o755)
  }
  const bundle = await build({
    absWorkingDir:root, entryPoints:['src/hosts/host-entry.ts'], format:'esm',
    bundle:true, write:false, platform:'node', target:'node22.5', metafile:true, minify:true,
  })
  // New dependencies must explicitly supply notices and be reviewed for portability.
  const zod = realpathSync(join(root,'node_modules/zod'))
  for (const source of Object.keys(bundle.metafile.inputs)) {
    const path = realpathSync(resolve(root,source))
    assert(path.startsWith(zod + '/') || path.startsWith(join(root,'src') + '/'), 'UNREVIEWED_HOST_DEPENDENCY')
  }
  assert(bundle.outputFiles.length === 1 && Object.values(bundle.metafile.outputs)
    .every(output => output.imports.every(i => i.path.startsWith('node:'))), 'UNBUNDLED_HOST_DEPENDENCY')
  add('dist/index.js',bundle.outputFiles[0].contents)
  add('licenses/zod/LICENSE',readFileSync(join(zod,'LICENSE')))
  return files
}

async function generate(runtime, temp, output, verify) {
  assert(lstatSync(output).isDirectory(), 'EXPECTED_OUTPUT_DIRECTORY')
  const prefix = 'gemux-host-' + project.version + '-' + target
  const name = prefix + '.tar.gz'
  const destination = join(output, name)
  const stage = join(temp,prefix)
  const files = [...stageNode(stage, runtime), ...await stageHost(stage)]
  const paths = files.map(file => prefix + '/' + file).sort()
  const candidate = join(temp,name)
  if (verify) {
    regular(destination)
    copyFileSync(destination,candidate)
  } else pack(temp,paths,candidate)
  assert.deepEqual(inspect(candidate,prefix),files.sort(),'UNEXPECTED_HOST_CONTENTS')
  const clean = join(temp,'empty host')
  mkdirSync(clean)
  command('tar',['-xzf',candidate,'-C',clean])
  for (const path of paths) {
    const file = join(clean,path)
    regular(file)
    const info = lstatSync(file)
    assert(!(info.mode & 0o7022) && !!(info.mode & 0o111) === !!(lstatSync(join(temp,path)).mode & 0o111)
      && sha(file) === sha(join(temp,path)), 'HOST_CONTENT_MISMATCH')
  }
  const cwd = join(clean,prefix)
  const run = (file,...args) => command(join(cwd,file),args,{cwd,encoding:'utf8',env:{HOME:clean,PATH:''}}).trim()
  assert.equal(run('node/bin/node','-p','process.version+" "+process.platform+"-"+process.arch'),
    runtime.version + ' ' + target, 'INVALID_NODE_RUNTIME')
  run('node/bin/node', '--input-type=module', '-e',
    'import {BridgeClient, privateHosts, runGeminiHost} from "./dist/index.js";' +
    'if (![BridgeClient, privateHosts, runGeminiHost].every(v => typeof v === "function")) process.exit(1)')
  const help = run('bin/gemux-host','--help')
  assert(['--setup', '--space-name', '--remote', '--install-service'].every(arg => help.includes(arg)), 'HOST_ENTRY_FAILED')
  assert(run('bin/gemux-host-service','--help').includes('restart'), 'HOST_SERVICE_ENTRY_FAILED')
  assert(run('bin/gemux-host-connector','--help').includes('--key'), 'HOST_CONNECTOR_ENTRY_FAILED')
  const sha256 = sha(candidate)
  if (!verify) copyFileSync(candidate,destination,constants.COPYFILE_EXCL)
  assert(sha(destination) === sha256, 'HOST_ARCHIVE_CHANGED')
  console.log(JSON.stringify({file:name,sha256,files:files.length,verified:target,node:runtime.version,node_sha256:runtime.digest}))
}
