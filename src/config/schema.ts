import { z } from 'zod'
import { webPreferences } from '../browser/preferences.js'

const mode = z.enum(['readonly', 'patch', 'exec'])
const delegationMode = z.enum(['off', 'manual', 'auto'])
const access = {
  enabled: z.boolean().default(true),
  delegation: delegationMode.default('manual'),
  pause_new: z.boolean().default(false),
}

function unique<T>(items: T[]) {
  return new Set(items).size === items.length
}

const name = z.string().regex(/^[A-Za-z0-9][\w.-]{0,127}$/).refine(key => !(key in Object.prototype))
const path = z.string().min(1).regex(/^[^\0\r\n]+$/)
const relative = path.refine(value =>
  !value.startsWith('-') && !value.includes('\\') &&
  !value.split('/').some(part => ['', '.', '..'].includes(part)),
)
const exact = relative.refine(value => !/[!*?[\]{}()]/.test(value))
const glob = relative.max(512).refine(value => !/[![\]{}()]/.test(value))
const names = z.array(name).refine(unique)

const port = z.int().min(1).max(65535)
const token = z.string().min(32).max(4096).regex(/^[\x21-\x7e]+$/).refine(t => !t.includes('${'))
const origin = z.httpUrl().refine(url => URL.canParse(url) && new URL(url).origin === url && !url.includes('*'))
// Keep the Serve ingress distinct from the Internet-facing Funnel listener.
export const privateOrigin = origin.refine(value => value.length <= 266 &&
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net:8443$/.test(value))
export const appMention = z.string().max(65).regex(/^@[A-Za-z0-9_.-]+(?: [A-Za-z0-9_.-]+)*$/)

function privateSubnet(bind: string, subnet: string) {
  const [base, width] = subnet.split('/')
  const [first, second] = bind.split('.').map(Number)
  const minimum = first === 10 ? 8 : first === 172 && second >= 16 && second < 32 ? 12
    : first === 192 && second === 168 ? 16 : 33
  if (Number(width) < minimum || Number(width) > 32) return false
  const number = (value: string) => value.split('.').reduce((n, octet) => n * 256 + Number(octet), 0)
  const size = 2 ** (32 - Number(width))
  return Math.floor(number(bind) / size) * size === number(base)
}

const consoleConfig = z.strictObject({
  bind: z.ipv4(), subnet: z.cidrv4(),
  port: port.default(8788), tls_port: port.default(8790),
  host: z.hostname().optional(),
}).refine(c => c.port !== c.tls_port && privateSubnet(c.bind, c.subnet))

const server = z.strictObject({
  ...access,
  // Registration preference only. The legacy delegation field remains an authorization ceiling.
  default_delegation: access.delegation,
  review: z.enum(['off', 'advisory', 'required']).default('off'),
  max_self_heal_retries: z.int().min(0).max(3).default(3),
  notify: z.boolean().default(true),
  appearance: z.enum(['system', 'dark', 'light']).default('system'),
  public_host: z.union([z.ipv4(), z.ipv6(), z.hostname()]).default('0.0.0.0'),
  public_port: port.default(8787),
  control_host: z.literal('127.0.0.1').default('127.0.0.1'),
  control_port: z.literal(8788).default(8788),
  mcp_secret: z.string().regex(/^[0-9a-f]{64}$/),
  admin_token: token,
  app_mention: appMention.default('@gemux'),
  allowed_origins: z.array(origin).refine(unique).default([]),
}).refine(s => s.public_port !== s.control_port)

const tunnel = z.strictObject({
  mode: z.enum(['off', 'cloudflared']).default('off'),
  token: token.optional(),
  public_url: origin.optional(),
}).refine(t => t.mode === 'off' || (!!t.token && t.public_url?.startsWith('https://') === true))

const egolite = z.strictObject({
  quiet: z.boolean().default(true),
  lifecycle: z.enum(['adaptive', 'resident', 'demand']).default('adaptive'),
  executable: path.optional(),
  account: path.optional(),
  web: webPreferences.optional(),
  launch: z.enum(['off', 'attach', 'start']).default('off'),
  cdp_port: port.default(9222),
  // One dedicated child of the private state directory, never a user profile.
  profile: name.optional(),
  tab_policy: z.literal('dynamic').default('dynamic'),
  max_tabs: z.int().positive().optional(),
  max_concurrency: z.int().positive().optional(),
  selectors: z.record(name, z.string().min(1)).default({}),
}).refine(e => e.max_tabs === undefined || e.max_concurrency === undefined || e.max_concurrency <= e.max_tabs)
  .refine(e => e.launch !== 'start' || Boolean(e.account && e.executable && e.selectors.account && e.selectors.editor))

const shell = /^(?:[adkztc]?sh|bash|fish|tcsh|dash|cmd|pwsh|powershell|nu|busybox|toybox)(?:\.exe)?$/i

function executable(command: string) {
  return command.split(/[\\/]/).at(-1) ?? ''
}

function fixedProgram({ cmd, args }: { cmd: string; args: string[] }) {
  const name = executable(cmd)
  if (!name || /^[-\s]|\s/.test(name) || shell.test(name) || name === 'gemux:worktree-check') return false
  // Reject explicit shell adapters inside fixed runners, including `env sh -c`.
  return !args.some((arg, index) =>
    shell.test(executable(arg)) && /^[-/]/.test(args[index + 1] ?? ''))
}

function scriptEntry(cmd: string, args: string[]) {
  if (!/^(?:node|nodejs|python[\d.]*|ruby|tsx)$/.test(executable(cmd))) return
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (/^(?:-e|-p|-c|-m|--eval|--print)(?:=|$)/.test(arg)) return
    if (/^(?:-r|--require|--import|--loader|--tsconfig)$/.test(arg)) {
      index++
    } else if (!arg.startsWith('-')) {
      return arg.replace(/^\.\//, '')
    }
  }
}

const preset = z.strictObject({
  cmd: path,
  args: z.array(z.string().regex(/^[^\0]*$/)).default([]),
  usage: z.array(z.enum(['manual', 'quick', 'verify'])).min(1).refine(unique),
  timeout_sec: z.int().positive().optional(),
  kind: z.enum(['check', 'typecheck', 'test']).optional(),
  depends_on: names.optional(),
  entries: z.array(exact).refine(unique).optional(),
  inputs: z.array(glob).refine(unique).optional(),
  min_tests: z.int().positive().optional(),
  warnings_as_errors: z.boolean().optional(),
  targets: z.strictObject({
    files: z.array(exact).refine(unique).optional(),
    packages: z.array(exact).refine(unique).optional(),
    scopes: names.optional(),
  }).optional(),
}).refine(fixedProgram).refine(p =>
  (p.min_tests === undefined && p.warnings_as_errors === undefined) ||
  (p.kind === 'test' && p.usage.includes('verify')), 'Test thresholds require a verification test preset'
).transform((p, ctx) => {
  const entry = p.usage.includes('verify') ? scriptEntry(p.cmd, p.args) : undefined
  if (entry !== undefined && !exact.safeParse(entry).success) {
    ctx.addIssue({ code: 'custom', message: 'Invalid verification entry' })
    return z.NEVER
  }
  const timeout_sec = p.timeout_sec ?? (p.kind === 'typecheck' ? 30 : 60)
  const entries = entry ? [...new Set([...(p.entries ?? []), entry])] : p.entries
  return { ...p, timeout_sec, ...(entries && { entries }) }
})

const permissions = z.strictObject({
  ...access,
  web: webPreferences.optional(),
  modes: z.array(mode).min(1).refine(unique).optional(),
  default_mode: mode.default('readonly'),
  trusted: z.boolean().default(false),
  allowed_write_globs: z.array(glob).refine(unique).default([]),
  forbidden_paths: z.array(glob).refine(unique).default([]),
  extra_read_roots: z.array(path).refine(unique).default([]),
  sensitive_read_allow: z.array(exact).refine(unique).default([]),
  presets: z.record(name, preset).default({}),
  gatekeeper: z.strictObject({
    enabled: z.boolean().default(true),
    verify_presets: names.default([]),
    upstream_presets: names.optional(),
    max_self_heal_retries: z.int().max(3).min(0).default(3),
  }).prefault({}),
  review: z.enum(['off', 'advisory', 'required']).default('off'),
  turn_timeout_sec: z.int().positive().default(300),
  snapshot_retention: z.int().positive().default(20),
})

function withModes<T extends z.infer<typeof permissions>>(w: T, ctx: z.RefinementCtx) {
  // A manual-only check assigned to the original caller must pin its entry
  // script just like a fixed check. Other manual commands keep their policy.
  for (const key of w.gatekeeper.upstream_presets ?? []) {
    const rule = w.presets[key]
    if (!rule || rule.usage.includes('verify')) continue
    const entry = scriptEntry(rule.cmd, rule.args)
    if (entry === undefined) continue
    if (!exact.safeParse(entry).success) {
      ctx.addIssue({ code: 'custom', message: 'Invalid caller check entry' })
      return z.NEVER
    }
    rule.entries = [...new Set([...(rule.entries ?? []), entry])]
  }
  return { ...w, modes: w.modes ?? (w.trusted ? [...mode.options] : ['readonly' as const]) }
}

function validPolicy(w: ReturnType<typeof withModes>) {
  if (!w.modes.includes(w.default_mode)) return false
  if (!w.trusted && (w.modes.some(m => m !== 'readonly') ||
      w.allowed_write_globs.length || Object.keys(w.presets).length)) return false
  const { verify_presets: fixed, upstream_presets: caller = [] } = w.gatekeeper
  if (caller.length && (!w.gatekeeper.enabled || !fixed.length)) return false
  return fixed.every((key, index, order) => {
    const check = w.presets[key]
    return check?.usage.includes('verify') &&
      check.depends_on?.every(dep => order.slice(0, index).includes(dep)) !== false
  }) && caller.every((key, index) => {
    const check = w.presets[key]
    return !fixed.includes(key) && check?.usage.includes('manual') && !check.targets &&
      !check.usage.includes('quick') &&
      check.depends_on?.every(dep => fixed.includes(dep) || caller.slice(0, index).includes(dep)) !== false
  })
}

export const workspaceSchema = permissions.extend({ root: path }).transform(withModes).refine(validPolicy)
const template = z.strictObject({
  approved: z.boolean().default(false),
  match: z.array(glob).min(1).refine(unique),
  policy: permissions.transform(withModes).refine(validPolicy).prefault({}),
})
const discovery = z.strictObject({
  trusted_roots: z.array(path).refine(unique).default([]),
  monorepo_globs: z.array(glob).refine(unique).default([]),
  exclude: z.array(glob).refine(unique).default([]),
  templates: z.record(name, template).default({}),
}).refine(d => !d.monorepo_globs.length || d.trusted_roots.length > 0)

const agent = z.strictObject({
  ...access,
  web: webPreferences.optional(),
  id: name,
  token,
  type: z.enum(['mock', 'mcp', 'native']).default('mock'),
  adapter: z.enum(['pi', 'stdio']).optional(),
  trusted_roots: z.array(path).refine(unique).default([]),
  workspaces: names,
  templates: names.default([]),
  modes: z.array(mode).refine(unique).default(() => [...mode.options]),
  policy_source: z.enum(['config', 'host']).default('config'),
}).refine(a => !a.adapter || a.type === 'native')
  .refine(a => a.policy_source !== 'host' || a.type === 'native' &&
    ((a.id === 'omp' && a.adapter === 'pi') || (a.id === 'hermes' && a.adapter === 'stdio')))

export const configSchema = z.strictObject({
  server,
  console: consoleConfig.optional(),
  bridge: z.strictObject({
    port, private_origin: privateOrigin.optional(), public_origin: origin.refine(site => site.startsWith('https://')).optional(),
  }).optional(),
  upstream_agents: z.array(agent),
  // Keys are opaque route identities, never client-supplied session names.
  session_preferences: z.record(z.string().regex(/^[a-f0-9]{64}$/),
    z.strictObject({ web: webPreferences })).optional(),
  workspaces: z.record(name, workspaceSchema),
  tunnel: tunnel.prefault({}),
  egolite: egolite.prefault({}),
  discovery: discovery.prefault({}),
})
  .refine(c => !c.bridge?.private_origin || (![c.bridge.port, c.server.public_port, c.console?.port, c.console?.tls_port].includes(8792)
    && c.bridge.private_origin !== c.bridge.public_origin && c.bridge.private_origin !== c.tunnel.public_url))
  .refine(c => !c.bridge || ![c.server.public_port, c.server.control_port].includes(c.bridge.port))
  .refine(c => !c.console || ![c.console.port, c.console.tls_port].includes(c.server.public_port))
  .refine(c => unique(c.upstream_agents.map(a => a.id)))
  .refine(c => unique([c.server.admin_token, c.server.mcp_secret, c.tunnel.token, ...c.upstream_agents.map(a => a.token)]))
  .refine(c => c.upstream_agents.every(a => a.workspaces.every(id => Object.hasOwn(c.workspaces, id))))
  .refine(c => c.upstream_agents.every(a => a.templates.every(id => Object.hasOwn(c.discovery.templates, id))))
  .refine(c => unique(Object.values(c.workspaces).map(w => w.root)))

export type Mode = z.infer<typeof mode>
export type Preset = z.infer<typeof preset>
export type Workspace = z.infer<typeof workspaceSchema>
export type Agent = z.infer<typeof agent>
export type Config = z.infer<typeof configSchema>

export function parseConfig(data: unknown): Config {
  const parsed = configSchema.safeParse(data)
  if (parsed.success) {
    const source = data as z.input<typeof configSchema>
    const { server, workspaces, discovery } = parsed.data
    // Old config files can allow automatic requests globally without opting individual agents in.
    // Only a separately configured registration default may seed a missing mode.
    parsed.data.upstream_agents.forEach((agent, i) => {
      if (source.upstream_agents[i].delegation === undefined) agent.delegation = server.default_delegation
    })
    function inherit(policy: Pick<Workspace, 'gatekeeper' | 'review'>, raw?: z.input<typeof permissions>) {
      policy.review = raw?.review ?? server.review
      policy.gatekeeper.max_self_heal_retries =
        raw?.gatekeeper?.max_self_heal_retries ?? server.max_self_heal_retries
    }
    for (const [id, workspace] of Object.entries(workspaces)) inherit(workspace, source.workspaces[id])
    for (const [id, t] of Object.entries(discovery.templates)) inherit(t.policy, source.discovery?.templates?.[id]?.policy)
    return parsed.data
  }
  // Never include raw keys, parser messages or supplied credentials in diagnostics.
  const issue = parsed.error.issues[0]
  const section = String(issue.path[0])
  const label = Object.hasOwn(configSchema.shape, section) ? section : 'configuration'
  throw Object.assign(new Error('Invalid ' + label + ' (' + issue.code + ')'), { code: 'INVALID_CONFIG' })
}

export function problem(code: string) {
  return Object.assign(new Error(code), { code })
}
