import { stat } from 'node:fs/promises'
import { problem } from '../config/schema.js'
import { applyHostChange, discoverHosts, previewHostChange, type HostChange } from './onboard.js'
import { digest } from './onboard-files.js'
import { initialize, previewSetup, type Setup } from './setup.js'

type Input = Setup & { apply?: string }
type HostEnvironment = { home?: string; cliPath?: string; searchPath?: readonly string[] }
interface Report {
  agent: 'omp' | 'hermes'
  mode: 'local' | 'remote'
  status: 'preview' | 'applied' | 'blocked'
  revision?: string
  adapter?: 'install' | 'migrate' | 'reuse'
  created?: boolean
  changed?: boolean
  code?: string
  next: string[]
}

// The adapter preview also binds the real token, generated only on apply.
// Compare its entire file plan separately across first-time initialization.
function filePlan({ path, hookPath, diff, status, changed, pluginEnabled, needsMigration }: HostChange) {
  return digest([path, hookPath, diff, status, changed, pluginEnabled, needsMigration])
}

/** Install only the named adapter. No service startup, network configuration,
 * browser launch, plugin activation, or delegation is implicit here. */
export async function bootstrap(input: Input, environment: HostEnvironment = {}): Promise<Report> {
  const { agent, apply } = input
  if (agent !== 'omp' && agent !== 'hermes') throw problem('INVALID_AGENT')
  const request = { host: agent, agent, action: 'install' } as const
  let mode: Report['mode'] = input.privateOrigin ? 'remote' : 'local'
  const blocked = (code: string, next: string): Report => ({ status: 'blocked', mode, agent, code, next: [next] })
  let staged, preview
  try {
    staged = await previewSetup(input)
    mode = staged.config.bridge?.private_origin ? 'remote' : 'local'
    const options = { ...environment, ...staged }
    const hosts = await discoverHosts(options, environment.searchPath)
    const client = hosts.find(item => item.host === agent)
    if (client?.detected === false) return blocked('AGENT_NOT_FOUND', 'install_agent')
    if (!client?.detected) return blocked('AGENT_UNKNOWN', 'check_agent_installation')
    preview = await previewHostChange(options, request)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code && ['CONFIG_CONFLICT', 'INVALID_CONFIG', 'PRIVATE_ORIGIN_CONFLICT',
      'AGENT_NOT_REGISTERED', 'AGENT_POLICY_CONFLICT'].includes(code)) return blocked(code, 'review_config')
    throw error
  }
  const root = await stat(staged.config.workspaces.project.root, { bigint: true })
  const revision = digest([staged.source, staged.existing, staged.config, preview.revision,
    String(root.dev), String(root.ino), String(root.birthtimeNs)])
  const adapter = preview.needsMigration ? 'migrate' : preview.changed ? 'install' : 'reuse'
  const report = { agent, mode, adapter, revision, changed: !staged.existing || preview.changed } as const
  if (apply === undefined) {
    return { ...report, status: 'preview', next: ['apply_revision'] }
  }
  if (apply !== revision) throw problem('CONFIG_CONFLICT')

  const installed = await initialize(input)
  if (installed.created === staged.existing) throw problem('CONFIG_CONFLICT')
  const live = await previewSetup(input)
  const current = { ...environment, ...live }
  const confirmed = await previewHostChange(current, request)
  if (staged.source !== live.source || filePlan(confirmed) !== filePlan(preview) ||
      (staged.existing && (confirmed.revision !== preview.revision || digest(live.config) !== digest(staged.config)))) {
    throw problem('CONFIG_CONFLICT')
  }
  const applied = await applyHostChange(current, { ...request, revision: confirmed.revision })
  const next = ['reload_agent', 'verify_readonly_delegation']
  if (agent === 'hermes' && !applied.pluginEnabled) next.unshift('enable_hermes_plugin')
  return { ...report, status: 'applied', created: installed.created, next }
}
