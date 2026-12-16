import { lstat, readlink, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { inside } from '../config/paths.js'
import { problem } from '../config/schema.js'
import { readHost } from './onboard-files.js'
import type { HostName, HostOptions } from './onboard.js'

const release = z.string().regex(/^\d+\.\d+\.\d+-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
const manifest = z.object({
  owner: z.literal('@tiezbro/gemux'), managed_cli: z.literal(true),
  platform: z.enum(['linux', 'darwin']), configPath: z.string().optional(), envFile: z.string().optional(),
  history: z.array(release).min(1), releases: z.record(release, z.string().regex(/^[a-f0-9]{64}$/)),
  configs: z.record(release, z.object({
    configPath: z.string(), envFile: z.string().optional(),
    sourceCli: z.string().refine(path => isAbsolute(path) && !/[\x00-\x1f]/.test(path) &&
      join(dirname(dirname(path)), 'dist/cli.js') === path).optional(),
  })).optional(),
})

/** Native loaders run package files directly. Check all dependencies and
 * resolve a managed "current" link only at the verified release root. */
export async function nativePackage(host: HostName, cliPath: string) {
  if (host !== 'omp' && host !== 'hermes') return
  const root = dirname(dirname(cliPath))
  const real = await realpath(root)
  const files = host === 'omp' ? ['omp/gemux.js'] : ['hermes/__init__.py', 'hermes/north.mjs']
  for (const file of ['dist/index.js', ...files.map(name => join('examples', name))]) {
    const path = join(root, file)
    const stat = await lstat(path).catch(() => null)
    if (!stat?.isFile() || stat.mode & 0o022 || ![0, process.getuid?.()].includes(stat.uid) ||
        await realpath(path) !== join(real, file)) throw problem('UNSAFE_HOST_PATH')
  }
  if (host === 'hermes') {
    const content = await readHost(root, join(root, 'examples/hermes/plugin.yaml'))
    if (!content || !/^name:\s*gemux\s*$/m.test(content)) throw problem('INVALID_CONFIG')
    return content
  }
}

/** Keep a service-owned symlink in generated commands, while checking its
 * actual target. An npm invocation may use it only for this service's files. */
export async function hostLaunch(options: HostOptions, home: string, host: HostName) {
  const cliPath = options.cliPath ?? await realpath(process.argv[1])
  const hint = options.cliPath ? undefined : process.env.GEMUX_MANAGED_CLI
  const local = { ...options, cliPath, previous: [] as string[], active: undefined as string | undefined }
  const roots = {
    linux: join(home, '.local/share/gemux-service'),
    darwin: join(home, 'Library/Application Support/io.github.tiezbro.gemux'),
  }
  const platform = inside(roots.linux, cliPath) ? 'linux' : inside(roots.darwin, cliPath) ? 'darwin' : process.platform
  if (platform !== 'linux' && platform !== 'darwin') return local
  const root = roots[platform]
  const direct = inside(root, cliPath)
  const stable = join(root, 'current/dist/cli.js')
  const required = hint !== undefined || stable === cliPath
  try {
    const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info && !required) return local
    if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error()
    const raw = await readHost(home, join(root, 'managed.json'), true)
    const record = raw && JSON.parse(raw)
    if (!record?.managed_cli && !required) return local
    const state = manifest.parse(record)
    const active = state.history.at(-1)!
    if (state.platform !== platform || !Object.hasOwn(state.releases, active)) throw Error()
    const entry = (id: string) => join(root, id, 'dist/cli.js')
    if (hint !== undefined && (hint !== stable || cliPath !== entry(active))) throw Error()
    const sameConfig = state.configPath && state.configPath === await realpath(options.configPath) &&
      state.envFile === (options.envFile ? await realpath(options.envFile) : undefined)
    if (!direct && !sameConfig) return local
    if (await readlink(join(root, 'current')) !== active) throw Error()
    for (const file of host === 'pi' ? ['cli.js', 'index.js'] : ['cli.js']) {
      const actual = join(root, active, 'dist', file)
      const stat = await lstat(actual)
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) ||
          await realpath(join(root, 'current/dist', file)) !== actual) throw Error()
    }
    const previous = Object.keys(state.releases).map(entry)
    // Treat only recorded native setup paths as candidates. inspect() still
    // compares the complete registration, including the agent and manifest.
    if (sameConfig && (host === 'omp' || host === 'hermes')) {
      for (const id of state.history) {
        if (!Object.hasOwn(state.releases, id)) continue
        const origin = state.configs?.[id]
        if (origin?.sourceCli && origin.configPath === state.configPath && origin.envFile === state.envFile) {
          previous.push(origin.sourceCli)
        }
      }
    }
    return { ...local, cliPath: stable, previous, active }
  } catch {
    throw problem('UNSAFE_MANAGED_CLI')
  }
}
