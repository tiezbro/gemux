import { randomBytes } from 'node:crypto'
import { lstat, mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { privateFile } from '../control-web/credentials.js'
import { load } from '../config/file.js'
import { inside } from '../config/paths.js'
import { parseConfig, privateOrigin as serveOrigin, problem } from '../config/schema.js'
import { digest } from './onboard-files.js'
import { tailscalePlan, tailscaleStatus } from './tailscale.js'

export type Setup = {
  directory: string
  project?: string
  publicOrigin?: string
  privateOrigin?: string
  agent?: string
  verify?: string
}

async function exists(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

/** Report only suggested origins and mapping commands. Do not start a listener
 * or expose the actual MCP path, credentials, or other devices in the plan. */
export async function networkPlan(
  { configPath, envFile }: { configPath?: string; envFile?: string },
  paths?: readonly string[],
) {
  const config = configPath ? (await load(resolve(configPath), { envFile })).config : undefined
  const remote = !config || !!config.bridge?.private_origin
  const mcpPort = config?.server.public_port ?? 8787
  const status = await tailscaleStatus({ privatePort: 8792, mcpPort }, paths)
  const site = status.dnsName && 'https://' + status.dnsName
  const privateSite = site && site + ':8443'
  if (config?.bridge?.private_origin && privateSite && config.bridge.private_origin !== privateSite) {
    throw problem('PRIVATE_ORIGIN_CONFLICT')
  }
  const existingHttps = !!(config?.bridge?.public_origin || config?.tunnel.public_url)
  const plan = tailscalePlan(status, { remote, existingHttps })
  return {
    state: status.state, version: status.version, ...plan,
    privateOrigin: plan.serve === 'configure' || plan.serve === 'reuse' ? privateSite : undefined,
    publicOrigin: plan.funnel === 'configure' || plan.funnel === 'reuse' ? site : undefined,
  }
}

async function prepare({ directory, project, publicOrigin, privateOrigin, agent, verify }: Setup, write: boolean) {
  if (!directory || !project) throw problem('PROJECT_REQUIRED')
  if (agent !== undefined && agent !== 'omp' && agent !== 'hermes') throw problem('INVALID_AGENT')
  if (privateOrigin !== undefined && (!serveOrigin.safeParse(privateOrigin).success || privateOrigin === publicOrigin)) {
    throw problem('INVALID_PRIVATE_ORIGIN')
  }
  const root = await realpath(project)
  const parent = await realpath(dirname(resolve(directory)))
  const home = join(parent, basename(resolve(directory)))
  if (!(await stat(root)).isDirectory() || inside(root, home) || inside(home, root)) throw problem('UNSAFE_STATE_DIRECTORY')
  if (publicOrigin && (!URL.canParse(publicOrigin) || new URL(publicOrigin).origin !== publicOrigin ||
      new URL(publicOrigin).protocol !== 'https:')) throw problem('INVALID_ORIGIN')
  if (verify) {
    const file = resolve(root, verify)
    if (!inside(root,file) || !/^[\w.][\w.\/-]*\.[cm]?js$/.test(verify) ||
        verify.split('/').some(part => !part || part === '.' || part === '..') ||
        !((await lstat(file)).isFile()) || await realpath(file) !== file) throw problem('INVALID_CHECK')
  }
  const configPath = join(home,'gemux.yaml')
  const envFile = join(home,'credentials.env')
  const stateDir = join(home,'state')
  for (const path of [home, stateDir]) {
    let info = await exists(path)
    if (!info && write) {
      await mkdir(path, { mode: 0o700 })
      info = await lstat(path)
    }
    if (info && (!info.isDirectory() || (info.mode & 0o077) || (process.getuid && process.getuid() !== info.uid))) {
      throw problem('UNSAFE_STATE_DIRECTORY')
    }
  }
  const existing = await exists(configPath)
  if (!existing) {
    const agents = ['pi','codex','claude','antigravity']
    if (agent) agents.push(agent)
    const template = (ref: (name: string) => string) => ({
      server: {delegation:'auto',default_delegation:'auto',public_host:'127.0.0.1',mcp_secret:ref('SOUTH'),admin_token:ref('ADMIN'),app_mention:'@gemux'},
      bridge: {port:8791,public_origin:publicOrigin,private_origin:privateOrigin},
      egolite: {launch:'off',quiet:true,lifecycle:'adaptive',web:{mode:'task',model:'neon'}},
      upstream_agents: agents.map(id => ({
        id,delegation:'auto',adapter:id==='pi'||id==='omp'?'pi':'stdio',type:'native',workspaces:['project'],
        ...(id === agent && { policy_source: 'host' }),
        token:ref(id.toUpperCase()),
      })),
      workspaces: {project:{root,trusted:true,delegation:'auto',allowed_write_globs:['**/*'],
        ...(verify ? { presets:{check:{cmd:process.execPath,args:[verify],kind:'check',usage:['verify','manual','quick']}},
          gatekeeper:{verify_presets:['check']} } : {})}},
    })
    const document = stringify(template(key => '${GEMUX_' + key + '}'))
    if (!write) {
      if (await exists(envFile)) throw problem('CONFIG_CONFLICT')
      // Stable stand-ins for adapter preview only. Neither the credential file
      // nor the YAML serializer receives their values.
      const config = parseConfig(template(key => digest(['preview', key])))
      return { configPath, envFile, stateDir, config, source: document, existing: false }
    }
    const secrets = ['ADMIN','SOUTH', ...agents.map(id => id.toUpperCase())]
    const credentials = secrets.map(key => 'GEMUX_' + key + '=' + randomBytes(32).toString('hex')).join('\n') + '\n'
    await writeFile(envFile, credentials, {flag:'wx', mode:0o600})
    let created = false
    try {
      await writeFile(configPath, document, {flag:'wx',mode:0o600})
      created = true
      await load(configPath,{envFile,stateDir})
    } catch (e) {
      if (created) await unlink(configPath)
      await unlink(envFile)
      throw e
    }
  }
  await privateFile(envFile)
  const {config, source} = await load(configPath,{envFile,stateDir})
  if (config.workspaces.project?.root !== root ||
      (publicOrigin && config.bridge?.public_origin !== publicOrigin) ||
      (verify && config.workspaces.project.presets.check?.args[0] !== verify)) throw problem('CONFIG_CONFLICT')
  if (privateOrigin && config.bridge?.private_origin !== privateOrigin) throw problem('PRIVATE_ORIGIN_CONFLICT')
  if (agent) {
    const actor = config.upstream_agents.find(a => a.id === agent)
    if (!actor) throw problem('AGENT_NOT_REGISTERED')
    if (actor.policy_source !== 'host' || !actor.workspaces.includes('project')) throw problem('AGENT_POLICY_CONFLICT')
  }
  return { configPath, envFile, stateDir, config, source, existing: !!existing }
}

export function previewSetup(input: Setup) { return prepare(input, false) }

/** All generated files stay private, outside the checkout. Re-running setup
 * validates an existing installation; it never rotates its credentials. */
export async function initialize(input: Setup) {
  const { configPath, envFile, stateDir, config, existing } = await prepare(input, true)
  return {created:!existing, configPath, envFile, stateDir, app:config.server.app_mention,
    agent: input.agent, privateOriginConfigured: !!config.bridge?.private_origin,
    originConfigured:!!config.bridge?.public_origin, fixedChecks:config.workspaces.project.gatekeeper.verify_presets,
    next:'Start the daemon, apply authorized network mappings and run gemux --report for the management URL.'}
}
