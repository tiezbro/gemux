import { Hono } from 'hono'
import { version } from '../version.js'
import { sanitize, signature } from '../core/delivery.js'
import type { Engine, JobData, TurnData } from '../core/engine.js'
import type { ConfigManager } from '../config/manager.js'
import type { Store } from '../store/repositories.js'
import { editSettings, settings } from './settings.js'
import type { TunnelHealth, TunnelStatus } from './tunnel-health.js'
import type { TunnelProcess } from '../hosts/cloudflared.js'
import { z, ZodError } from 'zod'
import { id, southInputs } from '../mcp/contracts.js'
import { appMention, problem } from '../config/schema.js'
import { defaultSendConfigured } from '../browser/preferences.js'
import { ConnectorClaim } from '../hosts/connector-claim.js'
import type { HostBridge } from '../browser/bridge.js'
import type { TailscaleStatus } from '../hosts/tailscale.js'
import type { HostBlock } from '../browser/bridge-client.js'
import { applyHostBatch, applyHostChange, discoverHosts, hostNames, previewHostBatch, previewHostChange } from '../hosts/onboard.js'
import { verificationLoop } from './verification-loop.js'
import { topology, browserIssue, browserStatus } from './topology.js'

const hostNotices: Record<HostBlock, string> = {
  PAGE_LOGIN: '请在专用浏览器中核实 Google 登录，完成后恢复执行器。',
  PAGE_CAPTCHA: 'Google 要求本人完成验证，网页委派已暂停。',
  PAGE_UNUSUAL_TRAFFIC: 'Google 提示网络异常流量，网页委派已暂停。请等待限制解除，避免重复刷新。',
  EGO_SPACE_MISSING: '未找到 Ego Lite 专用空间，请检查浏览器及空间归属。',
  EGO_SPACE_NOT_OWNED: 'Ego Lite 专用空间当前由用户控制，网页委派已暂停。',
}

export interface ConsoleOptions {
  config: ConfigManager
  engine: Engine
  store: Store<JobData, TurnData>
  tunnel?: TunnelHealth
  network?: () => Promise<TailscaleStatus>
  bridge?: HostBridge
  runtime?: () => {
    northRunning?: boolean; southRunning?: boolean
    executor?: boolean; web?: boolean; tabs?: number; concurrency?: number; activeSlots?: number
    blockReason?: HostBlock
    catalogServedAt?: number; browserRunning?: boolean; primaryLinked?: boolean; hostTabLimit?: number; tunnelProcess?: TunnelProcess
  }
  autostart?: { get(): Promise<boolean>; set(on: boolean): Promise<void> }
  onboarding?: { home?: string; cliPath?: string }
}

const hostChange = z.strictObject({
  host: z.enum(hostNames), agent: id, action: z.enum(['install', 'remove', 'restore']),
  backup: z.string().min(1).max(256).optional(),
})
const hostBatch = z.strictObject({ requests: z.array(hostChange).min(1).max(hostNames.length) })
const previewHost = z.union([hostChange, hostBatch])
const revisionField = { revision: z.string().regex(/^[a-f0-9]{64}$/) }
const applyHost = z.union([hostChange.extend(revisionField), hostBatch.extend(revisionField)])

/** Public pages see aggregate counters only. Never project a full job or configuration here. */
export function publicStatus({ config, store, runtime, bridge }: ConsoleOptions) {
  const current = runtime?.()
  return {
    version, uptimeSec: Math.floor(process.uptime()), memoryBytes: process.memoryUsage().rss,
    waitingForHandback: !!bridge?.waitingForHandback,
    connected: current?.executor === true, paused: config.paused || config.current.server.pause_new,
    ...store.delegationCounts(new Date().setHours(0, 0, 0, 0)),
  }
}

type Task = ReturnType<ConsoleOptions['store']['recentDelegations']>[number]

// The ledger can predate Task-only dispatch. Keep the recorded display
// fields separate from the preferences accepted for a new delegation.
function recordedWeb({ mode, model, thinking }: { mode: string; model: string; thinking?: string }) {
  return { mode, model, ...(mode === 'chat' && thinking === 'high' && { thinking }) }
}

function describe(row: Task) {
  const { data, created_at, updated_at, status, stage } = row
  const { progress, owner, next_action, mode, agent, workspace, branch, delivery, web } = data
  return {
    id: row.delegation_id, status, created_at, updated_at, stage, owner, next_action,
    started_at: row.started_at, finished_at: row.finished_at, writer: row.writer,
    tree_id: row.tree_id.slice(0, 16), tree_writer: row.tree_writer,
    agent, workspace, branch, mode, error: data.error?.code,
    autoInput: data.autoInput, nativeReceived: data.nativeReceived,
    web: web && recordedWeb(web),
    delivery: delivery && { source: delivery.source, bytes: delivery.bytes,
      host_received: delivery.host_received, displayed: delivery.displayed },
    title: data.request.prompt?.split(/[\n\r]/, 1)[0].trim() || row.delegation_id,
    steps: progress.plan?.steps.length ?? 0, completed: progress.completed?.length ?? 0,
  }
}

function detail(row: Task, store: ConsoleOptions['store']) {
  const { progress, handoff, review } = row.data
  const verification = progress.verification
  const passed = progress.upstream_checks?.filter(check =>
    verification?.accepted && progress.version === verification.version && check.version === verification.version)
    .map(check => check.preset) ?? []
  // Free-form acceptance notes can contain private data. Expose only the count.
  const pending = progress.pending_acceptance?.length ?? 0
  return {
    ...describe(row),
    plan: (progress.plan?.steps ?? []).map(({ id, description }) => ({
      id, description, completed: !!progress.completed?.includes(id),
    })),
    files: [...new Set([...(handoff?.files_changed ?? []), ...(progress.patches ?? []).flatMap(p => p.paths)])],
    conflicts: [...new Set([...(handoff?.conflicts ?? []), ...(progress.conflicts ?? []).flatMap(p => p.paths)])],
    reason: handoff?.reason, events: store.activity(row.delegation_id),
    upstream: pending || passed.length ? { pending, passed } : undefined,
    handoff: handoff && { reason: handoff.reason, fault: handoff.fault,
      applied: handoff.applied, completed: handoff.completed },
    verification: verification && {
      accepted: verification.accepted, attempt: verification.round, remaining: verification.remaining,
      cleanup_confirmed: verification.cleanup_confirmed, next_action: verification.next_action,
      checks: verification.checks.map(({ preset, status, errors }) => ({
        preset, status, errors: errors.map(({ code, category }) => ({ code, category })),
      })),
    },
    review: review?.verdict, review_source: review?.source, review_approved: review?.approved,
  }
}

function managedIssue(config: ConfigManager, state?: TunnelProcess) {
  if (config.current.tunnel.mode === 'off' || state === 'running') return
  switch (state) {
    case 'missing': return '未找到可信的 cloudflared 可执行文件'
    case 'unsafe': return '请核对运行平台、关联域名与隧道配置'
    case 'starting': return '正在启动 cloudflared'
    case 'exited': return 'cloudflared 进程已退出，请核对版本与隧道令牌后重启服务'
    case 'failed': return '无法启动 cloudflared，请检查安装与访问权限'
    default: return 'cloudflared 进程未运行'
  }
}

function eligibleAgents(config: ConfigManager) {
  const cfg = config.current
  const enabled = (policy: { enabled: boolean, pause_new: boolean, delegation: string }) =>
    policy.enabled && !policy.pause_new && policy.delegation !== 'off'
  return config.paused || !enabled(cfg.server) ? [] :
    cfg.upstream_agents.filter(a => a.type === 'native' && a.adapter && enabled(a) && a.modes.length &&
      (a.policy_source === 'host' ||
        a.workspaces.some(id => enabled(cfg.workspaces[id]) && a.modes.some(mode => cfg.workspaces[id].modes.includes(mode)))))
}

function inspectAdapters({onboarding,config}: ConsoleOptions) {
  if (!onboarding) return Promise.resolve([])
  return discoverHosts({...onboarding,config:config.current,configPath:config.configPath,envFile:config.envFile})
}

// A native claim proves tool use, but the local listener cannot attest which
// external origin forwarded it. Never substitute primaryLinked for a route check.
function httpsStatus({config, runtime, tunnel}: ConsoleOptions) {
  const issue = managedIssue(config, runtime?.().tunnelProcess)
  const site = config.current.bridge?.public_origin ?? config.current.tunnel.public_url
  const state: TunnelStatus = issue ? 'failed' : !site ? 'unconfigured' : tunnel?.status ?? 'failed'
  const detail = issue ?? {
    online: '已确认请求回到本机服务', failed: 'HTTPS 入口验证失败', unconfigured: '未配置公开入口',
    checking: '正在检查 HTTPS 入口', timeout: 'HTTPS 探测超时，暂未确认连通性', unknown: 'HTTPS 连通性待核实',
  }[state]
  return { tunnel: state === 'online', tunnelStatus: state,
    row: { status: state === 'online' ? 'ok' : state === 'failed' ? 'blocked' : 'off', detail } }
}

function diagram(options:ConsoleOptions, network:TailscaleStatus, adapters:Awaited<ReturnType<typeof inspectAdapters>>,
  https = httpsStatus(options)) {
  return topology(options,network,adapters,https.row,eligibleAgents(options.config).map(a=>a.id))
}

function diagnostics(options: ConsoleOptions) {
  const {config,store,runtime} = options
  const browser = browserIssue(options)
  const live = runtime?.()
  const cfg = config.current
  const health = store.health()
  const site = cfg.bridge?.public_origin ?? cfg.tunnel.public_url
  const https = httpsStatus(options)
  const validDb = health.foreign_keys && health.journal_mode === 'wal'
  const eligible = eligibleAgents(config)
  const deliveries = store.recentDelegations().flatMap(({ data }) => data.delivery ? [data.delivery] : [])
  const received = deliveries.filter(d => d.host_received).length
  const displayed = deliveries.filter(d => d.displayed).length
  const mention = cfg.server.app_mention
  const partial = cfg.egolite.launch === 'start' && !defaultSendConfigured(cfg.egolite.selectors, cfg.egolite.web)
  return { tunnelStatus: https.tunnelStatus, checks: [
    { id: 'config', label: '配置校验', status: config.paused || config.pendingRestart ? 'blocked' : 'ok',
      detail: config.paused ? '配置未通过校验，已暂停新委派' : config.pendingRestart ? '部分变更等待重启' : '已应用当前配置' },
    { id: 'storage', label: 'SQLite', status: validDb ? 'ok' : 'blocked',
      detail: validDb ? 'WAL 与外键约束已启用' : '请检查状态目录与数据库' },
    { id: 'agents', label: '上游范围', status: eligible.length ? 'ok' : 'off',
      detail: eligible.length + ' 个原生 Agent 已开放委派，其中 ' + eligible.filter(a => a.policy_source === 'host').length +
        ' 个继承当前工作树权限。客户端安装和实际可用权限需另行核验。' },
    { id: 'web', label: '网页通道', status: live?.web && !partial ? 'ok' : 'blocked',
      detail: browser ?? (partial ? '内置驱动缺少默认模式的发件选择器，请核对 egolite.selectors。' :
        live?.web ? '已接入网页调度通道，登录与应用关联单独核验' : '网页调度通道未连接') },
    { id: 'browser', label: '浏览器实例',
      status: live?.browserRunning === false ? 'off' : live?.browserRunning || live?.tabs !== undefined ? 'ok' :
        !live?.web ? 'off' : 'blocked',
      detail: live?.browserRunning === false ? '等待实际委派唤醒' :
        live?.tabs !== undefined ? '已观测到 ' + live.tabs + ' 个受管业务标签页' :
        live?.browserRunning ? '内置实例已启动' : '浏览器实例和标签页数量待核实' },
    { id: 'login', label: '应用关联与原生领取', status: live?.primaryLinked ? 'ok' : 'blocked',
      detail: live?.primaryLinked ? '已观察到原生领取成功。当前登录状态仍由专用浏览器核实' :
        '尚未确认原生领取。请本人在专用浏览器中核实登录和应用关联' },
    { id: 'mention', label: '应用提及名和工具清单', status: appMention.safeParse(mention).success ? 'ok' : 'blocked',
      detail: mention + ' · 服务定义了 ' + Object.keys(southInputs).length + ' 项工具，实际可用范围逐单核对' },
    { id: 'executor', label: '执行器', status: live?.executor ? 'ok' : 'blocked',
      detail: browser ?? (live?.executor ? '执行器已连接，每次调用仍需核验' :
        live?.blockReason ? hostNotices[live.blockReason] : '尚未连接执行器') },
    { id: 'tunnel', label: 'HTTPS 入口',
      status: https.row.status, detail: (site ? site + ' · ' : '') + https.row.detail },
    { id: 'delivery', label: '最近委派的交付记录',
      status: !deliveries.length ? 'off' : received === deliveries.length ? 'ok' : 'blocked',
      detail: deliveries.length + ' 份交付回执，宿主确认收件 ' + received + ' 份，确认展示 ' + displayed + ' 份' },
  ] }
}

// Shared by the authenticated console and the signed loopback request.
// Evidence covers the recent ledger only. Never infer terminal display or token use.
export async function deploymentSummary(options: ConsoleOptions) {
  const {config,store,bridge} = options
  const [status, adapters] = await Promise.all([options.network?.().catch(() => undefined),inspectAdapters(options),
    !managedIssue(config, options.runtime?.().tunnelProcess) && options.tunnel?.check()])
  const cfg = config.current
  const privateUrl = cfg.bridge?.private_origin
  const {waitingForHandback, online:hostOnline, state:hostState} = browserStatus(options)
  const live = options.runtime?.()
  const https = httpsStatus(options)
  const rows = store.recentDelegations()
  const received = rows.filter(r => r.data.delivery?.host_received)
  const native = received.filter(r => r.status === 'completed' && r.data.nativeReceived)
  const agents = cfg.upstream_agents.map(a => ({
    id:a.id, enabled:a.enabled, delegation:a.delegation, paused:a.pause_new,
    autoVerified:native.some(r => r.data.agent === a.id && r.data.autoInput),
  }))
  return sanitize({
    version, administrator:'admin', access:privateUrl ? 'tailnet' : 'local', managementUrl:privateUrl ?? 'http://127.0.0.1:' + cfg.server.control_port + '/',
    remote:!!privateUrl, network:status?.state ?? 'unknown', serve:status?.serve,
    topology:diagram(options,status ?? {state:'unknown'},adapters,https),
    catalogServedAt:live?.catalogServedAt, operationPermissions:'unverified',
    waitingForHandback, hostOnline, hostState, hostVersion:bridge?.devices?.current?.version,
    tunnel:https.tunnel, tunnelStatus:https.tunnelStatus,
    primaryLinked:!!live?.primaryLinked, paused:config.paused || cfg.server.pause_new,
    pendingRestart:config.pendingRestart, agents, defaultDelegation:cfg.server.default_delegation ?? 'manual',
    received:received.length, displayed:received.filter(r => r.data.delivery?.displayed).length,
    verified:native.length > 0,
    next:['check_management_access',
      ...(waitingForHandback ? ['return_control_to_agent'] : !hostOnline ? ['check_browser_host'] : !live?.executor ? ['check_browser_and_account'] : []),
      ...(https.tunnelStatus === 'failed' || https.tunnelStatus === 'unconfigured' ? ['check_https'] : []),
      ...(!live?.primaryLinked ? ['check_app_and_claim'] : []),
      ...(native.length ? [] : ['verify_readonly_delegation']),
      'compare_probe_and_original_terminal'],
  },cfg)
}

/** Mounted only behind the console's session check, origin check and CSRF guard. */
export function createConsoleApi(options: ConsoleOptions) {
  const app = new Hono()
  const { config, store, engine, autostart, runtime, onboarding } = options
  const connector = new ConnectorClaim(config)
  options.bridge?.attachConnector(connector)
  // Reads are scoped to opening the connection page or an explicit check.
  // Do not spawn a CLI for every overview poll.
  let network: Omit<TailscaleStatus,'dnsName'> = {state:'unknown'}
  let checkedAt = 0
  let pending: Promise<void> | undefined
  let adapters: Awaited<ReturnType<typeof inspectAdapters>> = []
  let inspectedAt = 0
  async function readAdapters() {
    adapters = await inspectAdapters(options)
    inspectedAt = Date.now()
    return adapters
  }
  function currentDiagram(https = httpsStatus(options)) {
    return diagram(options,checkedAt && Date.now()-checkedAt < 90_000 ? network : {state:'unknown'},
      Date.now()-inspectedAt < 90_000 ? adapters : [], https)
  }
  function readNetwork(force=false) {
    if (!options.network || (!force && Date.now() - checkedAt < 5000)) return
    return pending ??= options.network().then(({state,version,serve,funnel,serveConflict,funnelConflict}) => {
      network = {state,version,serve,funnel,serveConflict,funnelConflict}
    }, () => {network = {state:'unknown'}}).finally(() => {checkedAt = Date.now(); pending = undefined})
  }
  function connections() {
    const bridge = options.bridge
    const snapshot = bridge?.devices
    const copyChallenge = bridge?.copyChallenge
    const remote = !!config.current.bridge?.private_origin
    return {
      mode: snapshot?.current?.local || config.current.egolite.launch === 'start' ? 'local' : remote ? 'remote' : bridge ? 'local' : 'unknown',
      privateGateway: remote,
      network: checkedAt && Date.now() - checkedAt < 90_000 ? network : {state:'unknown'},
      checkedAt: checkedAt || undefined,
      host: {
        connectorClaim: connector.view(), canCopy:!!copyChallenge, copyChallenge,
        legacy: snapshot?.legacy, ...snapshot?.current, paired: !!snapshot?.current,
        ...browserStatus(options),
        seen: bridge?.lastHeartbeat, pending: snapshot?.pending ?? [], issue: bridge?.blockReason,
      },
    }
  }
  const clean = <T>(data: T) => sanitize(data, config.current)
  app.onError((e, c) => {
    const code = e instanceof ZodError || e instanceof SyntaxError ? 'INVALID_REQUEST'
      : 'code' in e && typeof e.code === 'string' && /^[A-Z_]{3,64}$/.test(e.code) ? e.code : 'INTERNAL_ERROR'
    return c.json({ error: code }, code === 'NOT_FOUND' ? 404 : code === 'CONFIG_CONFLICT' ? 409 :
      code === 'INTERNAL_ERROR' ? 500 : 400)
  })
  app.get('/config', async c => c.json(clean(await settings(config, store.recentSessions()))))
  app.post('/config/rescan', async c => {
    z.strictObject({}).parse(await c.req.json())
    if (!await config.reload()) throw problem('INVALID_CONFIG')
    return c.json(clean(await settings(config, store.recentSessions())))
  })
  app.get('/diagnostics', async c => {
    await Promise.all([readNetwork(true),readAdapters(),
      !managedIssue(config, runtime?.().tunnelProcess) && options.tunnel?.check(true)])
    return c.json(clean({ ...diagnostics(options), topology:currentDiagram(), connections: connections() }))
  })
  const hostOptions = () => ({
    ...onboarding, config: config.current, configPath: config.configPath, envFile: config.envFile,
  })
  app.get('/hosts', async c => {
    // Connection discovery is demand-driven. Overview polling only reads the result.
    if (!managedIssue(config, runtime?.().tunnelProcess)) void options.tunnel?.check()
    const [hosts] = await Promise.all([readAdapters(), readNetwork()])
    const https = httpsStatus(options)
    return c.json(clean({
      available: !!onboarding, hosts, connections: options.network ? connections() : undefined,
      ...(onboarding && { tunnel: https.tunnel, tunnelStatus: https.tunnelStatus, topology: currentDiagram(https) }),
    }))
  })
  app.post('/device/copy', async c => {
    const { device, challenge } = z.strictObject({
      device:z.string().regex(/^[a-f0-9]{16}$/), challenge:z.string().regex(/^[a-f0-9]{24}$/), confirmed:z.literal(true),
    }).parse(await c.req.json())
    if (!options.bridge) return c.json({error:'CONNECTOR_UNAVAILABLE'},409)
    const copied = await options.bridge.copyConnector(device,challenge)
    if (copied === undefined) return c.json({error:'CONNECTOR_UNCONFIRMED'},409)
    return copied ? c.json({copied}) : c.json({error:'CONNECTOR_COPY_FAILED'},409)
  })
  app.post('/device/connector', async c => {
    const { id, device } = z.strictObject({
      id: z.string().regex(/^[a-f0-9]{24}$/), device: z.string().regex(/^[a-f0-9]{16}$/), confirmed: z.literal(true),
    }).parse(await c.req.json())
    if (options.bridge?.devices?.current?.id !== device || !connector.approve(id, device)) {
      return c.json({error:'CONFIG_CONFLICT'},409)
    }
    return c.json({approved:true})
  })
  app.post('/device', async c => {
    const body = await c.req.json()
    if (!options.bridge) return c.json({error:'NO_REMOTE_HOST'},409)
    // Revocation must remain available even while an unresolved send holds a
    // writer. The engine continues to protect the affected binding and tree.
    if (body?.action !== 'revoke') {
      if (body?.action !== 'local' && !config.current.bridge?.private_origin) return c.json({error:'NO_REMOTE_HOST'},409)
      if (config.paused || config.pendingRestart) return c.json({error:'CONFIG_CONFLICT'},409)
    }
    options.bridge.changeDevice(body)
    return c.json(clean(connections()))
  })
  for (const operation of ['preview', 'apply']) app.post('/hosts/' + operation, async c => {
    if (!onboarding) return c.json({ error: 'ONBOARDING_UNAVAILABLE' }, 409)
    if (config.paused) return c.json({ error: 'INVALID_CONFIG' }, 409)
    const input = (operation === 'apply' ? applyHost : previewHost).parse(await c.req.json())
    const options = hostOptions()
    const configRevision = config.revision
    const preview = 'requests' in input ? await previewHostBatch(options, input.requests)
      : await previewHostChange(options, input)
    const revision = signature([configRevision, preview.revision])
    if (config.revision !== configRevision || config.paused) throw problem('CONFIG_CONFLICT')
    if (!('revision' in input)) return c.json(clean({ ...preview, revision }))
    if (revision !== input.revision) throw problem('CONFIG_CONFLICT')
    const applied = 'requests' in input ? await applyHostBatch(options, input.requests, preview.revision)
      : await applyHostChange(options, { ...input, revision: preview.revision })
    return c.json(clean({ ...applied, revision }))
  })
  app.post('/autostart', async c => {
    const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(await c.req.json())
    if (!autostart) return c.json({ error: 'AUTOSTART_UNAVAILABLE' }, 409)
    await autostart.set(enabled)
    if (await autostart.get() !== enabled) return c.json({ error: 'AUTOSTART_UNCONFIRMED' }, 409)
    return c.json({ enabled })
  })
  for (const name of ['preview', 'apply', 'restore'] as const) {
    app.post('/config/' + name, async c =>
      c.json(clean(await editSettings(config, name, await c.req.json(), store.recentSessions()))))
  }
  app.get('/deployment', async c => c.json(await deploymentSummary(options)))
  app.get('/overview', async c => {
    const system = publicStatus(options)
    const live = runtime?.()
    const https = httpsStatus(options)
    const recent = store.recentDelegations()
    const payload = {
      ...system, topology: clean(currentDiagram(https)), verificationLoop: clean(verificationLoop(store, recent)),
      setupComplete:engine.setupComplete, connections: clean(connections()), executor: system.connected,
      memory: system.memoryBytes, web: !!live?.web,
      executorIssue: browserIssue(options) ?? (!system.connected && live?.blockReason ? hostNotices[live.blockReason] : undefined),
      tunnel: https.tunnel, tunnelStatus: https.tunnelStatus, tunnelProcess: live?.tunnelProcess,
      tabs: live?.tabs, concurrency: live?.concurrency,
      activeSlots: live?.activeSlots, hostTabLimit: live?.hostTabLimit,
      catalogServedAt:live?.catalogServedAt,
      pendingRestart: config.pendingRestart, browserRunning: live?.browserRunning, primaryLinked: live?.primaryLinked,
      todayZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      autostart: await autostart?.get().catch(() => null) ?? null,
      tasks: recent.map(row => {
        const item = clean(describe(row))
        return { ...item, title: item.title.slice(0, 160) }
      }),
    }
    return c.json(payload)
  })
  app.get('/tasks/:id', c => {
    const row = store.recentDelegations(id.parse(c.req.param('id')))[0]
    if (!row) throw problem('NOT_FOUND')
    const item = clean(detail(row, store))
    return c.json({ ...item, title: item.title.slice(0, 160) })
  })
  app.post('/tasks/:id/cancel', async c => {
    z.strictObject({}).parse(await c.req.json())
    const key = id.parse(c.req.param('id'))
    if (!store.delegation(key)) throw problem('NOT_FOUND')
    await engine.cancel({ agent: '$admin', caller: '$admin' }, key)
    return c.json({ ok: true })
  })
  return app
}
