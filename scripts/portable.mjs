// Run node scripts/portable.mjs [--verify] [--output-dir DIR] after pnpm package.
// Recreate the production graph offline, without
// copying the development install, its store layout or any user configuration.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { parse } from 'yaml'
import { checkFiles } from './package-files.mjs'

const json = file => JSON.parse(readFileSync(file, 'utf8'))
const regular = file => assert(lstatSync(file).isFile(), 'Expected a regular file')
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const runtimeAsset = /\.(?:[cm]?[jt]s|tsx|css|html|json|map|md|markdown|png|ps1|sh|svg|ttf|txt|wasm|webmanifest|license)$/i
const untyped = /^(?:license(?:-mit)?|notice|xdg-open|node-which)$/i

/** Follow only edges present in the frozen production graph. Resolve a nested
 * version before a hoisted one, exactly as the installed package would. */
export function runtimeFiles(root, lock, dependencies) {
  root = realpathSync(root)
  const direct = lock.importers['.'].dependencies
  const versions = {}
  assert.deepEqual(Object.keys(direct).sort(), Object.keys(dependencies).sort(), 'Manifest disagrees with lockfile')
  for (const [name, { specifier, version }] of Object.entries(direct)) {
    assert(dependencies[name] === specifier && version.split('(')[0] === specifier, 'Direct dependency pin mismatch')
    versions[name] = version
  }
  const seen = new Set()
  const files = []
  function collect(edges, parents) {
    for (const [name, ref] of Object.entries(edges)) {
      assert(/^(?:@[\w-]+\/)?[\w-][\w.-]*$/.test(name), 'Unexpected dependency name')
      const version = ref.split('(')[0]
      const meta = lock.packages[name + '@' + version]
      const record = lock.snapshots[name + '@' + ref]
      assert(record && meta && !meta.os && !meta.cpu && !meta.libc, 'Unsupported or unlocked dependency')
      assert.match(meta.resolution.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
      const paths = parents.map(dir => join(dir, 'node_modules', name))
      const index = paths.findIndex(dir => lstatSync(join(root, dir), { throwIfNoEntry: false }))
      assert(index >= 0, 'Missing production dependency')
      const dir = paths[index]
      const location = join(root, dir)
      assert(lstatSync(location).isDirectory() && realpathSync(location) === location, 'Linked dependency')
      regular(join(location, 'package.json'))
      const manifest = json(join(location, 'package.json'))
      assert.equal(manifest.name, name)
      assert.equal(manifest.version, version, 'Dependency version mismatch')
      if (seen.has(dir)) continue
      seen.add(dir)
      assert(readdirSync(location, { withFileTypes: true }).some(f =>
        f.isFile() && /^licen[cs]e(?:$|[.-])/i.test(f.name)), 'Missing dependency license')
      walk(dir)
      collect({ ...record.dependencies, ...record.optionalDependencies }, [dir, ...parents.slice(index)])
    }
  }
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      // A nested node_modules must be admitted independently through collect.
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      assert(/^[\w@.+-]+$/.test(entry.name) && !/^(?:credentials|service-account|auth|secrets?|tokens?|sessions?)\.json$/i.test(entry.name),
        'Unexpected runtime file')
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else {
        assert(entry.isFile() && lstatSync(join(root, path)).nlink === 1, 'Unexpected dependency link')
        assert(runtimeAsset.test(entry.name) || untyped.test(entry.name), 'Unexpected runtime file')
        files.push(path)
      }
    }
  }
  collect(versions, [''])
  return files.sort()
}

const tar = (args, options = {}) => execFileSync('tar', args, {
  env: { PATH: process.env.PATH, LC_ALL: 'C', COPYFILE_DISABLE: '1' },
  maxBuffer: 192 * 1024 * 1024, timeout: 60_000, ...options,
})

function safePath(path) {
  return path.split('/').every(part => /^[\w@+][\w@.+-]*$/.test(part))
}

/** No links, device files, aliases, duplicate paths or traversal before extraction. */
export function inspect(archive, prefix) {
  regular(archive)
  const list = flags => tar([flags, archive], { encoding: 'utf8' }).trimEnd().split('\n')
  const paths = list('-tzf')
  const entries = list('-tvzf')
  assert(paths.length === entries.length && entries.every(line => line.startsWith('-')), 'Unexpected archive entry')
  assert.equal(new Set(paths.map(path => path.toLowerCase())).size, paths.length, 'Repeated archive path')
  return paths.map(path => {
    assert(path.startsWith(prefix + '/') && safePath(path), 'Unexpected archive path')
    return path.slice(prefix.length + 1)
  })
}

/** The input is a disposable staging directory. Force deterministic owner,
 * modes, ordering, gzip header and timestamps on both BSD and GNU tar. */
export function pack(dir, paths, archive) {
  const files = paths.toSorted()
  for (const path of files) {
    assert(safePath(path), 'Unexpected archive path')
    const file = join(dir, path)
    regular(file)
    chmodSync(file, lstatSync(file).mode & 0o111 ? 0o755 : 0o644)
    utimesSync(file, 0, 0)
  }
  const owner = process.platform === 'darwin'
    ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
    : ['--numeric-owner', '--owner=0', '--group=0']
  const bytes = tar(['-cf', '-', '--format=ustar', ...owner, '-T', '-'], { cwd: dir, input: files.join('\n') + '\n' })
  writeFileSync(archive, gzipSync(bytes, { level: 9 }))
}

function stage(root, temp, project, archive, prefix) {
  const files = inspect(archive, 'package')
  checkFiles(files)
  tar(['-xzf', archive, '-C', temp])
  const source = join(temp, 'package')
  const pkg = json(join(source, 'package.json'))
  assert.equal(pkg.name, '@tiezbro/gemux')
  assert.equal(pkg.version, project.version)
  assert.equal(pkg.license, 'GPL-3.0-only')
  assert.equal(pkg.bin.gemux, 'dist/cli.js')
  assert(!pkg.scripts && !pkg.devDependencies && !pkg.private, 'Expected the public npm manifest')
  assert.deepEqual(pkg.dependencies, project.dependencies)

  // The full importer is needed for frozen validation. Only copy approved
  // runtime files out of this isolated install, never pnpm's generated metadata.
  const deps = join(temp, 'dependencies')
  mkdirSync(deps)
  for (const name of ['package.json', 'pnpm-lock.yaml']) copyFileSync(join(root, name), join(deps, name))
  const lock = parse(readFileSync(join(deps, 'pnpm-lock.yaml'), 'utf8'))
  execFileSync('pnpm', ['install', '--prod', '--offline', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile',
    '--config.node-linker=hoisted', '--package-import-method=copy', '--verify-store-integrity'], {
    cwd: deps, timeout: 120_000, stdio: 'pipe',
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', COREPACK_ENABLE_NETWORK: '0',
      // pnpm/action-setup places the populated store under PNPM_HOME.
      // Match the initial install without inheriting registry credentials.
      PNPM_HOME: process.env.PNPM_HOME,
      npm_config_userconfig: '/dev/null', npm_config_globalconfig: '/dev/null', npm_config_offline: 'true',
    },
  })
  const runtime = runtimeFiles(deps, lock, pkg.dependencies)
  const paths = []
  for (const [from, names] of [[source, files], [deps, runtime]]) {
    for (const file of names) {
      const src = join(from, file)
      regular(src)
      assert.equal(realpathSync(src), src, 'Linked source path')
      const path = join(prefix, file)
      const target = join(temp, path)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(src, target)
      paths.push(path)
    }
  }
  return paths.sort()
}

function verify(archive, temp, prefix, paths, version) {
  const contents = inspect(archive, prefix).map(file => prefix + '/' + file)
  assert.deepEqual(contents, paths, 'Portable file list differs from the approved inputs')
  const clean = join(temp, 'clean')
  mkdirSync(clean)
  tar(['-xzf', archive, '-C', clean])
  for (const path of paths) {
    const file = join(clean, path)
    regular(file)
    assert.equal(sha(file), sha(join(temp, path)), 'Portable payload mismatch')
    assert(!(lstatSync(file).mode & 0o7022), 'Unexpected portable file permissions')
  }
  // This prefix has no ancestor node_modules. Clear inherited package lookup
  // paths and use a disposable home for the CLI and service manager.
  const cwd = join(clean, prefix)
  const home = join(temp, 'home')
  const state = join(temp, 'state')
  mkdirSync(home)
  mkdirSync(state)
  const run = (...args) => execFileSync(process.execPath, args, {
    cwd, encoding: 'utf8', timeout: 120_000, stdio: 'pipe',
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
  assert.equal(run('dist/cli.js', '--version'), version)
  assert.match(run('dist/cli.js', '--self-test'), /Read-only delegation passed over both MCP endpoints\. SQLite WAL integrity verified\./)
  const service = JSON.parse(run('scripts/user-service.mjs', 'install', '--offline', '--home', home,
    '--config', join(cwd, 'gemux.example.yaml'), '--state-dir', state))
  assert(service.installed && service.offline && service.version === version && service.entry.startsWith(home + '/'))
  assert.equal(run(service.entry, '--version'), version)
  const current = dirname(dirname(service.managed_cli))
  for (const file of ['examples/omp/gemux.js', 'examples/hermes/__init__.py',
    'examples/hermes/north.mjs', 'examples/hermes/plugin.yaml']) {
    const installed = join(current, file)
    regular(installed)
    assert.equal(realpathSync(installed), join(dirname(dirname(service.entry)), file))
    assert(!(lstatSync(installed).mode & 0o022), 'Unsafe managed adapter permissions')
    assert.equal(sha(installed), sha(join(cwd, file)), 'Managed adapter differs from the portable package')
  }
}

function main() {
  const { values } = parseArgs({ options: { verify: { type: 'boolean' }, 'output-dir': { type: 'string' } } })
  const root = resolve(import.meta.dirname, '..')
  const project = json(join(root, 'package.json'))
  assert.match(project.version, /^\d+\.\d+\.\d+$/)
  const prefix = 'gemux-' + project.version
  const release = join(root, 'release')
  const input = join(release, prefix + '.tgz')
  const output = resolve(values['output-dir'] ?? release)
  assert(lstatSync(release).isDirectory() && lstatSync(output).isDirectory(), 'Expected real release directories')
  const name = prefix + '-portable.tar.gz'
  const destination = join(output, name)
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'gemux-portable-')))
  try {
    regular(input)
    const source = join(temp, prefix + '.tgz')
    copyFileSync(input, source)
    const sourceHash = sha(source)
    const paths = stage(root, temp, project, source, prefix)
    const candidate = join(temp, name)
    if (values.verify) {
      regular(destination)
      copyFileSync(destination, candidate)
    }
    if (!values.verify) pack(temp, paths, candidate)
    verify(candidate, temp, prefix, paths, project.version)
    assert.equal(sha(input), sourceHash, 'npm archive changed during packaging')
    if (!values.verify) {
      const upload = mkdtempSync(join(output, 'stage-'))
      try {
        copyFileSync(candidate, join(upload, name))
        renameSync(join(upload, name), destination)
      } finally { rmSync(upload, { recursive: true, force: true }) }
    }
    const sha256 = sha(candidate)
    assert.equal(sha(destination), sha256, 'Portable file changed during verification')
    console.log(JSON.stringify({
      file: name, sha256, source_sha256: sourceHash, files: paths.length,
      verified: process.platform + '-' + process.arch, node: process.version,
    }))
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) main()
