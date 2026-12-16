#!/usr/bin/env node
// Manage only the paired browser host. Keep this package installed at its current path.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { validOrigin } from './host-pair.mjs'

const label = 'io.github.tiezbro.gemux-host'
const service = 'gemux-host.service'
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const digest = data => createHash('sha256').update(data).digest('hex')
const check = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }) }
const printable = text => typeof text === 'string' && !/[\x00-\x1f\x7f]/.test(text)

function privateFile(path, maxBytes) {
  const info = stat(path)
  return info?.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
    (info.mode & 0o077) === 0 && info.size > 0 && info.size <= maxBytes
}

function candidate({key, 'space-name': space, url, remote}, { packageDir, home, mac }) {
  check(printable(space) && space.trim() && space.length <= 100, 'INVALID_SPACE')
  check(printable(key) && isAbsolute(key) && privateFile(key, 4096) &&
    (remote || privateFile(key + '.account', 4096)), 'PRIVATE_PAIRING_REQUIRED')
  check(!remote || url === undefined, 'AMBIGUOUS_TRANSPORT')
  if (remote !== undefined && remote !== 'auto') check(validOrigin(remote), 'INVALID_REMOTE')
  if (url !== undefined) {
    check(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(url) && URL.canParse(url), 'INVALID_BRIDGE_URL')
  }
  const entry = join(packageDir, 'scripts/ego-host.mjs')
  for (const path of [entry, join(packageDir, 'scripts/ego-worker.mjs'), join(packageDir, 'scripts/host-pair.mjs'),
    join(packageDir, 'dist/index.js')]) {
    check(stat(path)?.isFile(), 'MISSING_HOST_BUILD')
  }
  const argv = [process.execPath]
  if (!isBuiltin('node:sqlite')) argv.push('--experimental-sqlite')
  argv.push(entry, '--space-name=' + space, '--key', key)
  if (remote) argv.push('--remote', remote)
  if (url) argv.push('--url', url)
  check(argv.every(printable) && printable(home) && !home.includes(':'), 'INVALID_PATH')
  // ego-browser is registered by the browser's first-run onboarding.
  const path = home + '/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
  if (mac) {
    const xml = value => '<string>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</string>'
    return [
      '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
      '<key>Label</key>' + xml(label), '<key>ProgramArguments</key><array>', ...argv.map(xml), '</array>',
      '<key>EnvironmentVariables</key><dict><key>PATH</key>' + xml(path) + '</dict>',
      '<key>RunAtLoad</key><true/>', '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
      '<key>ThrottleInterval</key><integer>20</integer>', '<key>Umask</key><integer>63</integer>',
      '</dict></plist>', '',
    ].join('\n')
  }
  const quote = value => '"' + value.replace(/[\\"]/g, c => '\\' + c).replaceAll('%', '%%') + '"'
  return [
    '[Unit]', 'Description=gemux browser host', 'After=network.target',
    '[Service]', 'Type=simple', 'UMask=0077', 'Environment=' + quote('PATH=' + path),
    'ExecStart=' + argv.map(arg => quote(arg.replaceAll('$', () => '$$'))).join(' '),
    'Restart=on-failure', 'RestartSec=20', '[Install]', 'WantedBy=default.target', '',
  ].join('\n')
}

// A separate receipt prevents adopting user-written units, including modified copies.
function owned(unit) {
  const receipt = unit + '.sha256'
  if (!stat(receipt)) {
    check(!stat(unit), 'SERVICE_CONFLICT')
    return
  }
  check(privateFile(unit, 65536) && privateFile(receipt, 64), 'SERVICE_CHANGED')
  const hash = readFileSync(receipt, 'utf8')
  check(digest(readFileSync(unit)) === hash, 'SERVICE_CHANGED')
  return hash
}

// A user-level launcher keeps the pairing path on the browser machine.
// Only its path is embedded, never the key or the app connector address.
function connectorCommand(home, unit, options, packageDir) {
  const bin = join(home,'.local/bin')
  const file = join(bin,'gemux-host-connector')
  const receipt = unit + '.connector.sha256'
  const remote = !!options.remote
  function checkDirectory() {
    for (const dir of [join(home,'.local'), bin]) {
      const info = stat(dir)
      check(!info || (info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o022)), 'UNSAFE_SERVICE_DIRECTORY')
    }
  }
  function registered() {
    checkDirectory()
    if (!stat(receipt)) return false
    check(privateFile(receipt,64) && privateFile(file,65536) &&
      digest(readFileSync(file)) === readFileSync(receipt,'utf8'), 'CONNECTOR_CHANGED')
    return true
  }
  function remove() {
    if (!stat(receipt) || !registered()) return
    unlinkSync(file)
    unlinkSync(receipt)
  }
  if (!remote) return { remove }
  const entry = join(packageDir, 'scripts/host-connector.mjs')
  check(stat(entry)?.isFile(), 'MISSING_HOST_BUILD')
  const quote = arg => "'" + arg.replaceAll("'", "'\\''") + "'"
  const command = [process.execPath, entry, '--key', options.key].map(quote).join(' ')
  const contents = '#!/bin/sh\nset -eu\nexec ' + command + ' "$@"\n'
  const installed = registered()
  check(installed ? readFileSync(file,'utf8') === contents : !stat(file), 'CONNECTOR_CONFLICT')
  const install = () => {
    if (registered()) return false
    mkdirSync(bin,{recursive:true,mode:0o700})
    checkDirectory()
    writeFileSync(file,contents,{flag:'wx',mode:0o700,flush:true})
    try { writeFileSync(receipt,digest(contents),{flag:'wx',mode:0o600,flush:true}) }
    catch (error) {
      if (privateFile(file,65536) && readFileSync(file,'utf8') === contents) unlinkSync(file)
      throw error
    }
    return true
  }
  return { install, remove }
}

function manager(unit, mac, spawn) {
  const domain = 'gui/' + process.getuid()
  const target = domain + '/' + label
  function command(args, allowed = []) {
    const result = spawn(mac ? '/bin/launchctl' : '/usr/bin/systemctl', mac ? args : ['--user', ...args], {
      timeout: 20_000, encoding:'utf8', stdio:['ignore','pipe','pipe'], maxBuffer:128 * 1024,
    })
    check(result.status === 0 || allowed.includes(result.status), 'SERVICE_MANAGER_FAILED')
    return result
  }
  function query() {
    if (mac) {
      const { status, stdout } = command(['print', target], [113])
      if (status) return { loaded:false, active:false }
      check(stdout.match(/^\s*path = (.+)$/m)?.[1] === unit, 'SERVICE_CONFLICT')
      return { loaded:true, active:/^\s*state = running$/m.test(stdout) }
    }
    const { stdout } = command(['show', service, '--property=FragmentPath,ActiveState,UnitFileState,DropInPaths'], [4])
    const value = k => stdout.split('\n').find(row => row.startsWith(k + '='))?.slice(k.length + 1)
    const path = value('FragmentPath')
    check((!path || path === unit) && !value('DropInPaths'), 'SERVICE_CONFLICT')
    return { loaded:!!path, active:value('ActiveState') === 'active', enabled:value('UnitFileState') === 'enabled' }
  }
  function stop(before) {
    if (mac) {
      if (!before.loaded) return
      command(['bootout', target])
      // launchd can still list a job while it tears down the process.
      // Wait for removal before dropping our ownership receipt.
      for (let i=0; i<20; i++) {
        if (!query().loaded) return
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
      }
      check(!query().loaded, 'SERVICE_STATE_UNCONFIRMED')
    } else command(['disable','--now',service])
  }
  function start(before, restart) {
    if (mac) {
      // Keep an already registered unit loaded. Re-registering immediately
      // after bootout races launchd's asynchronous teardown on macOS.
      if (!before.loaded) command(['bootstrap', domain, unit])
      else command(restart ? ['kickstart', '-k', target] : ['kickstart', target])
    } else {
      command(['daemon-reload'])
      query()
      command(restart ? ['restart', service] : ['enable', '--now', service])
    }
    for (let i=0; i<20; i++) {
      const state = query()
      if (state.active && state.loaded && (restart || mac || state.enabled)) return state
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
    }
    check(false, 'SERVICE_STATE_UNCONFIRMED')
  }
  return { query, stop, start, reload: () => { if (!mac) command(['daemon-reload']) } }
}

export function hostService(args, { home, platform, packageDir, spawn }) {
  if (args.length === 1 && args[0] === '--help') return {
    usage: [
      'node scripts/host-service.mjs plan|install --space-name NAME --key PRIVATE_FILE [--url LOOPBACK | --remote auto|https://device.tail.ts.net:8443]',
      'node scripts/host-service.mjs status|restart|uninstall',
    ],
    requirements: 'Pair with ego-host first. Keep this package and the Node executable at their installed paths.',
  }
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      'space-name': { type: 'string' }, key: { type: 'string' }, url: { type: 'string' }, remote: { type: 'string' },
    },
  })
  const [action] = positionals
  check(positionals.length === 1 && ['plan','install','status','restart','uninstall'].includes(action), 'INVALID_ACTION')
  check(platform === 'darwin' || platform === 'linux', 'UNSUPPORTED_PLATFORM')
  home = realpathSync(home)
  const mac = platform === 'darwin'
  const unit = join(home, mac ? 'Library/LaunchAgents/' + label + '.plist' : '.config/systemd/user/' + service)
  for (let p = dirname(unit); p !== home; p = dirname(p)) {
    const info = stat(p)
    check(!info || info.isDirectory(), 'UNSAFE_SERVICE_DIRECTORY')
  }
  const previous = owned(unit)
  const report = { action, platform, installed: !!previous, applied: false }
  const installing = action === 'plan' || action === 'install'
  if (!installing) check(!Object.keys(values).length, 'UNEXPECTED_OPTIONS')
  const content = installing && candidate(values, { home, mac, packageDir })
  if (installing) {
    report.transport = values.remote ? 'tailscale' : 'loopback'
    check(!previous || previous === digest(content), 'SERVICE_CONFLICT')
  }
  const connector = connectorCommand(home, unit, values, packageDir)
  if (action === 'plan') return report
  const managerApi = manager(unit, mac, spawn)
  if (action === 'status') {
    const state = managerApi.query()
    check(previous || !state.loaded, 'SERVICE_CONFLICT')
    return { ...report, ...state }
  }
  check(installing || previous, 'NOT_INSTALLED')
  mkdirSync(dirname(unit), { recursive:true, mode:0o700 })
  const lock = unit + '.lock'
  const receipt = unit + '.sha256'
  mkdirSync(lock, { mode:0o700 })
  try {
    check(owned(unit) === previous, 'SERVICE_CHANGED')
    const before = managerApi.query()
    check(previous || !before.loaded, 'SERVICE_CONFLICT')
    function remove(hash, state) {
      check(owned(unit) === hash, 'SERVICE_CHANGED')
      if (state.loaded || state.enabled) managerApi.stop(state)
      check(owned(unit) === hash, 'SERVICE_CHANGED')
      unlinkSync(unit)
      unlinkSync(receipt)
      managerApi.reload()
    }
    if (action === 'uninstall') {
      connector.remove()
      remove(previous, before)
      const state = managerApi.query()
      check(!state.active && !state.loaded, 'SERVICE_STATE_UNCONFIRMED')
      return { ...report, ...state, installed:false, applied:true }
    }
    if (installing && previous && before.active && (mac || before.enabled)) {
      return { ...report, ...before, applied: connector.install?.() ?? false }
    }
    if (!previous) {
      const create = { flag:'wx', mode:0o600, flush:true }
      writeFileSync(unit, content, create)
      try { writeFileSync(receipt, digest(content), create) }
      catch (error) {
        if (privateFile(unit, 65536) && readFileSync(unit, 'utf8') === content) unlinkSync(unit)
        throw error
      }
    }
    let added = false
    try {
      added = connector.install?.() ?? false
      const state = managerApi.start(before, action === 'restart')
      return { ...report, ...state, installed:true, applied:true }
    } catch (error) {
      if (added) connector.remove()
      // Remove only a newly registered unit whose identity still matches.
      if (!previous) remove(digest(content), managerApi.query())
      throw error
    }
  } finally { rmdirSync(lock) }
}

if (process.argv[1] && process.argv[1] !== '-' && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    const result = hostService(process.argv.slice(2), {
      home: realpathSync(userInfo().homedir), platform: process.platform,
      packageDir: dirname(import.meta.dirname), spawn: spawnSync,
    })
    console.log(JSON.stringify(result))
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.code) ? error.code : 'INVALID_REQUEST'
    console.error(JSON.stringify({ error: code }))
    process.exitCode = 1
  }
}
