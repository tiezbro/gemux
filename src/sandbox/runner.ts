import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Workspace } from '../config/schema.js'
import { worktreeCommand } from '../gatekeeper/worktree-check.js'
import { linuxRunner } from './linux-runner.js'
import { PathGuard } from './path-guard.js'
import { failure } from './read-source.js'

export interface RunnerStatus {
  available: boolean
  backend?: 'seatbelt' | 'landlock'
  reason?: string
  blocked?: Readonly<Record<string, string>>
}

interface Program {
  path: string
  manager?: string
  cached?: string
}

const backend = process.platform === 'darwin' ? 'seatbelt'
  : process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) ? 'landlock' : undefined
const launcher = backend === 'landlock' ? '/usr/bin/python3' : '/usr/bin/sandbox-exec'

export function requireRunner(status?: RunnerStatus) {
  if (!backend || !status?.available || status.backend !== backend) failure('RUNNER_UNAVAILABLE')
  return backend
}

/** Resolve once on the host. A script in an approved subdirectory must not
 * accidentally select a different binary via a relative or empty PATH entry. */
export async function runnerProgram(guard: PathGuard, cmd: string): Promise<Program> {
  const cwd = await guard.read('.')
  if (backend === 'seatbelt' && /^(?:npm|pnpm|yarn)$/.test(basename(cmd))) failure('RUNNER_FORK_UNAVAILABLE')
  const paths = cmd.includes('/') ? [cwd] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  for (const base of paths) {
    const file = resolve(base, cmd)
    if (!await access(file, constants.X_OK).then(() => true, () => false)) continue
    const path = await realpath(file)
    if (!(await stat(path)).isFile()) continue
    const local = relative(cwd, file)
    const target = relative(cwd, path)
    if (!local.startsWith('../') || !target.startsWith('../')) {
      if (path !== await guard.read(local, { followSymlinks: false })) failure('EXEC_FORBIDDEN')
    } else if (cmd.includes('/') && !isAbsolute(cmd)) failure('EXEC_FORBIDDEN')
    return packageRuntime(guard, path)
  }
  failure('RUNNER_PROGRAM_UNAVAILABLE')
}

// Limit package-runner access to the selected installation, never the user's
// global package cache. A Corepack shim needs an already cached, exact pin.
async function packageRuntime(guard: PathGuard, path: string): Promise<Program> {
  if (!/\/(?:node_modules\/npm\/bin\/npm-cli\.js|pnpm\/bin\/pnpm\.cjs|corepack\/dist\/pnpm\.js)$/.test(path)) return { path }
  if (backend !== 'landlock') failure('RUNNER_FORK_UNAVAILABLE')
  if (!relative(guard.root, path).startsWith('../')) failure('EXEC_FORBIDDEN')
  const program: Program = { path, manager: dirname(dirname(path)) }
  if (/\/corepack\/dist\/pnpm\.js$/.test(path)) {
    const file = await guard.read('package.json', { followSymlinks: false })
    const pin = JSON.parse(await readFile(file, 'utf8')).packageManager
    const version = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha\d+\.[a-f0-9]+)?$/.exec(pin)?.[1]
    if (!version) failure('RUNNER_PNPM_NOT_PINNED')
    const cache = process.env.COREPACK_HOME ??
      join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'node/corepack')
    const install = join(cache, 'v1/pnpm', version)
    if (!isAbsolute(install) || await realpath(install).catch(() => '') !== install) {
      failure('RUNNER_PNPM_NOT_CACHED')
    }
    await access(join(install, 'bin/pnpm.cjs'), constants.R_OK).catch(() => failure('RUNNER_PNPM_NOT_CACHED'))
    program.cached = install
  }
  return program
}

// Never grant an entire project subtree. Its .git data, links, hard links,
// protected paths, nested repos and unapproved new files must stay unreadable.
async function readable(guard: PathGuard, deadline: number, signal?: AbortSignal) {
  const root = await guard.read('.')
  const files = [root]
  const binaries: string[] = []
  const directories = ['']
  for (const path of directories) {
    const entries = await readdir(join(root, path), { withFileTypes: true })
    // Bound parallel I/O and observe revocation even in a large flat folder.
    for (let i = 0; i < entries.length; i += 32) {
      if (signal?.aborted) failure('CANCELLED')
      if (Date.now() >= deadline) failure('DEADLINE_EXPIRED')
      await Promise.all(entries.slice(i, i + 32).map(async child => {
        const bin = /(?:^|\/)node_modules\/\.bin$/.test(path) && !child.isDirectory()
        if (!child.isFile() && !child.isDirectory() && !(bin && child.isSymbolicLink())) return
        const name = join(path, child.name)
        if (/^@\d+(\/|$)/.test(name)) return
        const allowed = await guard.read(name, { followSymlinks: bin }).catch(error => {
          if (error.code !== 'FORBIDDEN_PATH') throw error
        })
        if (!allowed) return
        if (bin && /(?:^|\/)node_modules\//.test(relative(root, allowed))) binaries.push(allowed)
        // A symlink never grants access to its target. The target must also
        // be found and checked by the regular file traversal.
        if (child.isSymbolicLink()) return
        files.push(allowed)
        if (child.isDirectory()) directories.push(name)
      }))
    }
  }
  return { files, binaries }
}

// A separate session can outlive a POSIX process group. Seatbelt permits
// worker threads, but must deny process-fork (including posix_spawn).
function seatbelt(files: string[], program: string, scratch: string) {
  const literal = (path: string) => '(literal ' + JSON.stringify(path) + ')'
  return `(version 1)
    (deny default)
    (import "dyld-support.sb")
    (allow sysctl-read)
    (allow signal process-info* (target self))
    (allow process-exec ${literal(program)})
    (allow file-read-metadata (subpath "/opt/homebrew/opt") (subpath "/usr/local/opt")
      (path-ancestors ${JSON.stringify(files[0])}) (path-ancestors ${JSON.stringify(scratch)}))
    (allow file-read* file-map-executable
      (subpath "/usr/lib") (subpath "/System/Library")
      (regex #"^/(opt/homebrew|usr/local)/Cellar/.+[.]dylib$")
      ${literal(program)})
    (allow file-read* (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/null")
      ${files.map(literal).join('\n')})
    (allow file-write-data (literal "/dev/null"))
    (allow file-read* file-write* (subpath ${JSON.stringify(scratch)}))`
}

export async function prepareRunner(
  guard: PathGuard, program: Program, args: string[], deadline: number, signal?: AbortSignal,
) {
  const { files, binaries } = await readable(guard, deadline, signal)
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-run-')))
  const scratch = join(dir, 'scratch')
  const close = () => rm(dir, { recursive: true, force: true })
  try {
    await mkdir(scratch, { mode: 0o700 })
    const runtime = program.manager ? [program.manager] : []
    const cache = join(dir, 'corepack')
    if (program.cached) {
      // Corepack enumerates versions even for an exact pin. Let it enumerate
      // a private one-version view without granting the whole cache.
      const packages = join(cache, 'v1/pnpm')
      await mkdir(packages, { recursive: true })
      await symlink(program.cached, join(packages, basename(program.cached)))
      runtime.push(program.cached, cache)
    }
    const env = { HOME: scratch, TMPDIR: scratch, OPENSSL_CONF: '/dev/null',
      ...(runtime.length && { npm_config_offline: 'true', npm_config_update_notifier: 'false',
        npm_config_globalconfig: join(scratch, 'global.npmrc'), npm_config_userconfig: join(scratch, 'user.npmrc'),
        COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_AUTO_PIN: '0' }),
      ...(program.cached && { COREPACK_HOME: cache }),
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) }
    const policy = join(dir, 'policy')
    const content = backend === 'landlock' ? JSON.stringify([files, scratch, process.execPath, runtime, binaries])
      : seatbelt(files, program.path, scratch)
    await writeFile(policy, content, { flag: 'wx', mode: 0o600 })
    const prefix = backend === 'landlock' ? ['-I', '-S', '-B', '-c', linuxRunner] : ['-f']
    return { cmd: launcher, args: [...prefix, policy, program.path, ...args], env, close }
  } catch (error) {
    await close()
    throw error
  }
}

const canary = `
  const fs = require('node:fs')
  const path = require('node:path')
  const blocked = fn => { try { fn(); return false } catch { return true } }
  if (fs.readFileSync('allowed', 'utf8') !== 'yes' ||
      !blocked(() => fs.readFileSync('../forbidden')) ||
      !blocked(() => fs.writeFileSync('allowed', 'no'))) process.exit(1)
  fs.writeFileSync(path.join(process.env.TMPDIR, 'test'), 'ok')
  const child = require('node:child_process').spawnSync(process.execPath,
    ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  if (process.platform === 'darwin' ? child.error?.code !== 'EPERM' : child.status !== 0) process.exit(1)
  process.stdout.write('isolated')
`

/** Check the actual OS boundary using only host-owned synthetic input.
 * An unavailable facility must never trigger an unconfined fallback. */
export async function probeRunner(workspace?: Workspace, protected_paths?: string[]): Promise<RunnerStatus> {
  if (workspace && (!workspace.enabled || !workspace.trusted)) return { available: false, reason: 'RUNNER_FORBIDDEN' }
  if (!backend) return { available: false, reason: 'RUNNER_OS_UNSUPPORTED' }
  try {
    await access(launcher, constants.X_OK)
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-probe-')))
    try {
      const cwd = join(dir, 'project')
      await mkdir(cwd)
      await writeFile(join(cwd, 'allowed'), 'yes')
      await writeFile(join(dir, 'forbidden'), 'no')
      const plan = await prepareRunner(new PathGuard(cwd), { path: process.execPath }, ['-e', canary], Date.now() + 3000)
      try {
        const { stdout } = await promisify(execFile)(plan.cmd, plan.args, {
          env: plan.env, cwd, timeout: 3000, killSignal: 'SIGKILL',
        })
        if (stdout !== 'isolated') failure('RUNNER_UNAVAILABLE')
      } finally {
        await plan.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  } catch {
    return { available: false, reason: backend === 'landlock' ? 'RUNNER_LANDLOCK_UNAVAILABLE' : 'RUNNER_SEATBELT_UNAVAILABLE' }
  }
  if (!workspace) return { available: true, backend }
  const blocked: Record<string, string> = Object.create(null)
  try {
    const guard = new PathGuard(workspace.root, { ...workspace, worktree_only: true, protected_paths })
    await guard.read('.')
    for (const [name, preset] of Object.entries(workspace.presets)) {
      if (preset.cmd === worktreeCommand) continue
      try {
        await runnerProgram(guard, preset.cmd)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        blocked[name] = code?.startsWith('RUNNER_') ? code : 'RUNNER_PROGRAM_UNAVAILABLE'
      }
    }
  } catch {
    return { available: false, reason: 'RUNNER_TREE_UNAVAILABLE' }
  }
  return { available: true, backend, blocked }
}
