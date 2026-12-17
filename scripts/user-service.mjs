#!/usr/bin/env node
// User-scoped service manager. The offline path never contacts a service
// manager, and a dry run does not create even the installation directory.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const name = '@tiezbro/gemux'
const source = resolve(import.meta.dirname, '..')
const label = 'io.github.tiezbro.gemux'
const sha = data => createHash('sha256').update(data).digest('hex')
const stat = file => lstatSync(file, { throwIfNoEntry: false })
const read = file => readFileSync(file, 'utf8')
const requireFact = (ok, code) => { if (!ok) throw Object.assign(new Error(), { code }) }

function locations(flags) {
  const isolated = flags.offline || flags['dry-run']
  requireFact(isolated || (!flags.home && !flags.platform), 'ISOLATION_REQUIRED')
  requireFact(!flags.offline || isAbsolute(flags.home ?? ''), 'TEMP_HOME_REQUIRED')
  const home = realpathSync(flags.home ?? userInfo().homedir)
  requireFact(!flags.offline || (home !== '/' && home !== realpathSync(userInfo().homedir)), 'TEMP_HOME_REQUIRED')
  const platform = flags.platform ?? process.platform
  requireFact(platform === 'linux' || platform === 'darwin', 'UNSUPPORTED_PLATFORM')
  const mac = platform === 'darwin'
  const root = join(home, mac ? 'Library/Application Support/' + label : '.local/share/gemux-service')
  const unit = join(home, mac ? 'Library/LaunchAgents/' + label + '.plist' : '.config/systemd/user/gemux.service')
  // Never follow a redirected user service directory or overwrite a linked unit.
  for (const start of [dirname(unit), root, root + '-backups']) {
    for (let dir = start; dir !== home; dir = dirname(dir)) {
      const info = stat(dir)
      requireFact(!info || info.isDirectory(), 'UNSAFE_SERVICE_DIRECTORY')
    }
  }
  const managed = stat(root)
  requireFact(!managed || (managed.uid === process.getuid() && !(managed.mode & 0o077)), 'UNSAFE_SERVICE_DIRECTORY')
  return { platform, mac, root, unit, metadata: join(root, 'managed.json'), link: join(root, 'current'), isolated }
}

function serviceArgs(flags, { root, unit }) {
  const args = []
  for (const key of ['config', 'env-file', 'state-dir']) {
    const path = flags[key]
    if (key === 'env-file' && path === undefined) continue
    requireFact(isAbsolute(path ?? '') && !/[\x00-\x1f]/.test(path), 'INVALID_PATH')
    const info = stat(path)
    requireFact(key === 'state-dir' ? info?.isDirectory() : info?.isFile(), 'INVALID_PATH')
    const target = realpathSync(path)
    requireFact(target !== unit && target !== root && !target.startsWith(root + '/'), 'RESERVED_PATH')
    args.push('--' + key, target)
  }
  return args
}

function definition(mac, entry, args, stable) {
  const argv = [process.execPath, entry, ...args]
  if (mac) {
    const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    return [
      '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
      '<key>Label</key><string>' + label + '</string>', '<key>ProgramArguments</key><array>',
      ...argv.map(arg => '<string>' + xml(arg) + '</string>'), '</array>',
      '<key>EnvironmentVariables</key><dict><key>GEMUX_MANAGED_CLI</key><string>' + xml(stable) + '</string></dict>',
      '<key>RunAtLoad</key><true/>', '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
      '<key>Umask</key><integer>63</integer>', '</dict></plist>', '',
    ].join('\n')
  }
  const quote = arg => '"' + arg.replace(/[\\"]/g, ch => '\\' + ch).replaceAll('%', '%%') + '"'
  return [
    '# Managed by ' + name, '[Unit]', 'Description=gemux', 'After=network.target',
    '[Service]', 'Type=simple', 'UMask=0077', 'Environment=GEMUX_USER_UNIT=gemux.service',
    'Environment=' + quote('GEMUX_MANAGED_CLI=' + stable),
    'ExecStart=' + argv.map(arg => quote(arg.replace(/\$/g, () => '$$'))).join(' '), 'Restart=on-failure', 'RestartSec=3',
    '[Install]', 'WantedBy=default.target', '',
  ].join('\n')
}

function walk(base, visit, path = '', packageFiles = false) {
  for (const item of readdirSync(join(base, path), { withFileTypes: true })) {
    if (packageFiles && /^(node_modules|\.git|\.npmrc|\.env(?:\..*)?)$/.test(item.name)) continue
    const file = join(path, item.name)
    if (item.isDirectory()) walk(base, visit, file, packageFiles)
    else visit(file, item)
  }
}

function digest(root) {
  const entries = []
  walk(root, (path, item) => {
    requireFact(item.isFile() || item.isSymbolicLink(), 'UNSAFE_RELEASE_FILE')
    const file = join(root, path)
    entries.push([path, item.isFile() ? sha(readFileSync(file)) : 'link:' + readlinkSync(file)])
  })
  return sha(JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))
}

// Follow declared production dependencies only. Materialize package links
// inside each release so an npm replacement cannot break a rollback.
function packagePlan() {
  const pkg = JSON.parse(read(join(source, 'package.json')))
  requireFact(pkg.name === name && /^\d+\.\d+\.\d+$/.test(pkg.version), 'INVALID_PACKAGE')
  const files = new Map()
  const links = new Map()
  const copies = new Map()
  function collect(dir, dest) {
    const manifest = JSON.parse(read(join(dir, 'package.json')))
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }
    for (const dep of Object.keys(dependencies).sort()) {
      requireFact(/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(dep), 'INVALID_DEPENDENCY')
      let found
      for (let parent = dir; ; parent = dirname(parent)) {
        const target = join(parent, 'node_modules', dep)
        if (stat(join(target, 'package.json'))?.isFile()) { found = realpathSync(target); break }
        if (parent === dirname(parent)) break
      }
      if (!found && (manifest.optionalDependencies?.[dep] || manifest.peerDependenciesMeta?.[dep]?.optional)) continue
      requireFact(found, 'MISSING_DEPENDENCY')
      if (!copies.has(found)) {
        const path = join('packages', String(copies.size))
        copies.set(found, path)
        walk(found, (file, item) => {
          requireFact(item.isFile(), 'UNSAFE_PACKAGE_FILE')
          files.set(join(path, file), join(found, file))
        }, '', true)
        collect(found, path)
      }
      const link = join(dest, 'node_modules', dep)
      links.set(link, relative(dirname(link), copies.get(found)))
    }
  }
  // Native registrations load these entrypoints through the managed current
  // link. Keep them pinned with dist, without copying unrelated example files.
  for (const file of [
    'package.json', 'gemux.example.yaml', 'scripts/user-service.mjs',
    'examples/omp/gemux.js', 'examples/hermes/__init__.py', 'examples/hermes/north.mjs', 'examples/hermes/plugin.yaml',
  ]) {
    const origin = join(source, file)
    const info = stat(origin)
    requireFact(info?.isFile() && realpathSync(origin) === origin, 'INVALID_PACKAGE')
    if (file.startsWith('examples/')) requireFact(!(info.mode & 0o022), 'INVALID_PACKAGE')
    files.set(file, origin)
  }
  walk(source, (file, item) => {
    requireFact(item.isFile(), 'UNSAFE_PACKAGE_FILE')
    files.set(file, join(source, file))
  }, 'dist', true)
  requireFact(files.has('dist/cli.js') && files.has('dist/index.js'), 'MISSING_BUILD')
  collect(source, '')
  return { version: pkg.version, files, links }
}

function stage(root, id, plan, unit) {
  const tmp = mkdtempSync(join(root, '.staging-'))
  try {
    for (const [path, src] of plan.files) {
      const target = join(tmp, path)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(src, target)
    }
    for (const [path, target] of plan.links) {
      mkdirSync(dirname(join(tmp, path)), { recursive: true })
      symlinkSync(target, join(tmp, path))
    }
    writeFileSync(join(tmp, 'service-unit'), unit, { flag: 'wx', mode: 0o600 })
    const hash = digest(tmp)
    renameSync(tmp, join(root, id))
    return hash
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

function write(path, value) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, value, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function checkLink(link, expected) {
  const info = stat(link)
  requireFact(expected ? info?.isSymbolicLink() && info.uid === process.getuid() && info.nlink === 1 &&
    readlinkSync(link) === expected : !info, 'SERVICE_ENTRY_CHANGED')
}

// The service binary stays pinned to one release. All generated host
// registrations use this single directory link, including Pi's index.js.
function switchLink(link, expected, target) {
  checkLink(link, expected)
  if (target === expected) return
  if (!target) return unlinkSync(link)
  if (!expected) return symlinkSync(target, link)
  const temp = link + '.' + randomUUID()
  symlinkSync(target, temp)
  try {
    checkLink(link, expected)
    renameSync(temp, link)
  } finally { rmSync(temp, { force: true }) }
}

function inspect({ root, unit, metadata, platform, link }) {
  const safe = path => {
    const f = stat(path)
    return f?.isFile() && f.nlink === 1 && f.uid === process.getuid()
  }
  if (!stat(metadata)) {
    requireFact(!stat(unit), 'SERVICE_CONFLICT')
    requireFact(!stat(root) || !readdirSync(root).length, 'SERVICE_CONFLICT')
    return
  }
  requireFact(safe(metadata) && safe(unit), 'SERVICE_CHANGED')
  const state = JSON.parse(read(metadata))
  const ids = Object.keys(state.releases ?? {})
  requireFact(state.owner === name && state.platform === platform && Array.isArray(state.history) &&
    state.history.length && state.history.every(id => ids.includes(id)), 'INVALID_SERVICE_RECORD')
  for (const id of ids) {
    requireFact(/^\d+\.\d+\.\d+-[a-f0-9-]{36}$/.test(id) && stat(join(root, id))?.isDirectory() &&
      digest(join(root, id)) === state.releases[id], 'RELEASE_CHANGED')
  }
  const expected = read(join(root, state.history.at(-1), 'service-unit'))
  requireFact(read(unit) === expected, 'SERVICE_CHANGED')
  checkLink(link, state.managed_cli ? state.history.at(-1) : undefined)
  return state
}

function backup({ root, unit, metadata }) {
  const dir = join(root + '-backups', new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID())
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  write(join(dir, 'service-unit'), read(unit))
  write(join(dir, 'managed.json'), read(metadata))
  return dir
}

function manager({ mac, unit, isolated }) {
  const domain = 'gui/' + process.getuid()
  const target = domain + '/' + label
  const command = (args, allow = []) => {
    requireFact(!isolated, 'ISOLATION_REQUIRED')
    const result = spawnSync(mac ? '/bin/launchctl' : '/usr/bin/systemctl', mac ? args : ['--user', ...args], {
      timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 128 * 1024,
    })
    requireFact(result.status === 0 || allow.includes(result.status), 'SERVICE_MANAGER_FAILED')
    return result
  }
  const query = () => {
    if (isolated) return { active: null, enabled: null }
    if (mac) {
      const probe = command(['print', target], [113])
      if (probe.status) return { loaded: false, active: false }
      const loadedPath = probe.stdout.match(/^\s*path = (.+)$/m)?.[1]
      requireFact(loadedPath === unit, 'SERVICE_CONFLICT')
      return { loaded: true, active: /^\s*state = running$/m.test(probe.stdout) }
    }
    const result = command(['show', 'gemux.service', '--property=FragmentPath,ActiveState,UnitFileState'], [4])
    const value = key => result.stdout.split('\n').find(line => line.startsWith(key + '='))?.slice(key.length + 1)
    const file = value('FragmentPath')
    requireFact(!file || file === unit, 'SERVICE_CONFLICT')
    return { loaded: !!file, active: value('ActiveState') === 'active', enabled: value('UnitFileState') === 'enabled' }
  }
  const unload = before => {
    if (isolated) return
    if (mac) {
      if (before.loaded) command(['bootout', target])
    } else command(['disable', '--now', 'gemux.service'])
  }
  const apply = (install, before) => {
    if (isolated) return query()
    if (mac) {
      if (install) command(['bootstrap', domain, unit])
    } else {
      command(['daemon-reload'])
      if (install && before.enabled) command(['enable', 'gemux.service'])
      if (install && before.active) command(['restart', 'gemux.service'])
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      const after = query()
      if (after.active === !!(install && (mac || before.active)) &&
          (mac || after.enabled === !!(install && before.enabled))) return after
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
    }
    throw Object.assign(new Error(), { code: 'SERVICE_STATE_UNCONFIRMED' })
  }
  return { query, apply, unload }
}

function run() {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true, options: {
      config: { type: 'string' }, 'env-file': { type: 'string' }, 'state-dir': { type: 'string' },
      home: { type: 'string' }, platform: { type: 'string' }, offline: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    },
  })
  const [action] = positionals
  requireFact(positionals.length === 1 && ['install', 'upgrade', 'rollback', 'uninstall', 'status'].includes(action), 'INVALID_ACTION')
  const paths = locations(flags)
  const { root, unit, metadata, link, mac, platform } = paths
  const existing = inspect(paths)
  const current = existing?.history.at(-1)
  const service = manager(paths)
  const before = service.query()
  requireFact(existing || !before.loaded, 'SERVICE_CONFLICT')
  const previous_version = current?.split('-')[0]
  const report = { action, platform, unit, previous_version, dry_run: !!flags['dry-run'], offline: !!flags.offline }
  const stable = join(link, 'dist/cli.js')
  if (action === 'status') return { ...report, ...before, version: previous_version, installed: !!existing,
    managed_cli: existing?.managed_cli && stable }
  const installing = action === 'install'
  const removing = action === 'uninstall'
  requireFact(installing ? !existing : existing, installing ? 'SERVICE_EXISTS' : 'NOT_INSTALLED')
  const history = [...existing?.history ?? []]
  if (action === 'rollback') {
    requireFact(history.length > 1, 'NO_PREVIOUS_RELEASE')
    history.pop()
  }
  const plan = installing || action === 'upgrade' ? packagePlan() : undefined
  if (plan) history.push(plan.version + '-' + randomUUID())
  const id = history.at(-1)
  const entry = join(root, id, 'dist/cli.js')
  const args = plan && serviceArgs(flags, paths)
  const candidate = plan ? definition(mac, entry, args, stable) : read(join(root, id, 'service-unit'))
  const outcome = { ...report, version: id.split('-')[0], entry, managed_cli: removing ? undefined : stable }
  if (flags['dry-run']) return { ...outcome, candidate: removing ? null : candidate, applied: false }

  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lock = join(root, '.manager-lock')
  mkdirSync(lock, { mode: 0o700 })
  try {
    const previousTarget = existing?.managed_cli ? current : undefined
    const nextTarget = removing ? undefined : id
    checkLink(link, previousTarget)
    requireFact(existing ? read(metadata) === JSON.stringify(existing) : !stat(metadata), 'SERVICE_CHANGED')
    const releases = { ...existing?.releases }
    const configs = { ...existing?.configs }
    if (plan) configs[id] = {
      configPath: args[1], envFile: args[2] === '--env-file' ? args[3] : undefined,
      // --setup may have installed a native loader from this exact package
      // before the service-owned current link existed.
      sourceCli: realpathSync(plan.files.get('dist/cli.js')),
    }
    const saved = existing && backup(paths)
    mkdirSync(dirname(unit), { recursive: true, mode: 0o700 })
    if (plan) releases[id] = stage(root, id, plan, candidate)
    let status, switched = false
    try {
      requireFact(existing ? read(unit) === read(join(root, current, 'service-unit')) : !stat(unit), 'SERVICE_CHANGED')
      if (mac || removing) service.unload(before)
      switchLink(link, previousTarget, nextTarget)
      switched = true
      if (removing) unlinkSync(unit)
      else {
        write(unit, candidate)
        write(metadata, JSON.stringify({ owner: name, platform, history, releases, managed_cli: true,
          configs, configPath: configs[id]?.configPath, envFile: configs[id]?.envFile }))
      }
      status = service.apply(!removing, installing ? { active: true, enabled: true } : before)
    } catch (error) {
      if (switched) switchLink(link, nextTarget, previousTarget)
      if (error.code === 'SERVICE_CHANGED') {
        if (plan) rmSync(join(root, id), { recursive: true })
        throw error
      }
      // Restore the prior unit and its startup preference if the new one
      // failed to load. A failed restoration keeps all recovery evidence.
      if (mac || installing) service.unload(service.query())
      if (saved) {
        write(unit, read(join(saved, 'service-unit')))
        write(metadata, read(join(saved, 'managed.json')))
      } else {
        rmSync(unit, { force: true })
        rmSync(metadata, { force: true })
      }
      service.apply(!!saved, before)
      if (plan) rmSync(join(root, id), { recursive: true })
      throw error
    }
    if (removing) {
      for (const key of Object.keys(releases)) rmSync(join(root, key), { recursive: true })
      unlinkSync(metadata)
    }
    // The service must not rewrite a client registration without a fresh preview.
    const followUp = installing ? {
      next: ['preview_existing_setup_before_agent_reload'],
      hint: 'If OMP or Hermes was configured with --setup, repeat the same preview. For adapter=migrate, ' +
        'review the new revision, apply it with --apply, then verify adapter=reuse before reloading the client.',
    } : {}
    return { ...outcome, ...status, installed: !removing, applied: true, backup: saved, ...followUp }
  } finally {
    rmdirSync(lock)
    if (!readdirSync(root).length) rmdirSync(root)
  }
}

try {
  console.log(JSON.stringify(run()))
} catch (error) {
  console.error('gemux service failed (' + (/^[A-Z_]+$/.test(error.code) ? error.code : 'INVALID_REQUEST') + ')')
  process.exitCode = 1
}
