import { randomBytes } from 'node:crypto'
import { lstat, mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { privateFile } from '../control-web/credentials.js'
import { load } from '../config/file.js'
import { inside } from '../config/paths.js'
import { problem } from '../config/schema.js'

type Setup = { directory: string; project?: string; publicOrigin?: string; verify?: string }

async function exists(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

/** All generated files stay private, outside the checkout. Re-running setup
 * validates an existing installation; it never rotates its credentials. */
export async function initialize({ directory, project, publicOrigin, verify }: Setup) {
  if (!directory || !project) throw problem('PROJECT_REQUIRED')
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
  const prior = await exists(home)
  if (!prior) await mkdir(home, { mode: 0o700 })
  const dir = await lstat(home)
  if (!dir.isDirectory() || (dir.mode & 0o077) || (process.getuid && process.getuid() !== dir.uid)) {
    throw problem('UNSAFE_STATE_DIRECTORY')
  }
  const configPath = join(home,'gemux.yaml')
  const envFile = join(home,'credentials.env')
  const stateDir = join(home,'state')
  if (!await exists(stateDir)) await mkdir(stateDir, { mode:0o700 })
  const state = await lstat(stateDir)
  if (!state.isDirectory() || (state.mode & 0o077) || (process.getuid && process.getuid() !== state.uid)) {
    throw problem('UNSAFE_STATE_DIRECTORY')
  }
  const existing = await exists(configPath)
  if (!existing) {
    const agents = ['pi','codex','claude','antigravity']
    const secrets = ['ADMIN','SOUTH', ...agents.map(id => id.toUpperCase())]
    const credentials = secrets.map(key => 'GEMUX_' + key + '=' + randomBytes(32).toString('hex')).join('\n') + '\n'
    const document = stringify({
      server: {public_host:'127.0.0.1',mcp_secret:'${GEMUX_SOUTH}',admin_token:'${GEMUX_ADMIN}',app_mention:'@gemux'},
      bridge: {port:8791,public_origin:publicOrigin},
      egolite: {launch:'off',quiet:true,lifecycle:'adaptive',web:{mode:'task',model:'neon'}},
      upstream_agents: agents.map(id => ({
        id,adapter:id==='pi'?'pi':'stdio',type:'native',workspaces:['project'],
        token:'${GEMUX_' + id.toUpperCase() + '}',
      })),
      workspaces: {project:{root,trusted:true,allowed_write_globs:['**/*'],
        ...(verify ? { presets:{check:{cmd:process.execPath,args:[verify],kind:'check',usage:['verify','manual','quick']}},
          gatekeeper:{verify_presets:['check']} } : {})}},
    })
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
  const {config} = await load(configPath,{envFile,stateDir})
  if (config.workspaces.project?.root !== root ||
      (publicOrigin && config.bridge?.public_origin !== publicOrigin) ||
      (verify && config.workspaces.project.presets.check?.args[0] !== verify)) throw problem('CONFIG_CONFLICT')
  return {created:!existing, configPath, envFile, stateDir, app:config.server.app_mention,
    originConfigured:!!config.bridge?.public_origin, fixedChecks:config.workspaces.project.gatekeeper.verify_presets,
    next:'Start the daemon and open the local console. Pair the browser host and select upstream integrations.'}
}
