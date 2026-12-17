import type { ConsoleOptions } from './console.js'
import type { HostState as Adapter } from '../hosts/onboard.js'
import type { TailscaleStatus } from '../hosts/tailscale.js'
import { version } from '../version.js'

function row(id:string, label:string, ok:boolean | undefined, yes:string, no:string) {
  return { id, label, status:ok ? 'ok' : ok === undefined ? 'off' : 'blocked', detail:ok ? yes : no }
}

export function browserStatus({bridge,runtime}:ConsoleOptions) {
  const state = bridge?.state ?? 'unknown'
  const waitingForHandback = !!bridge?.waitingForHandback
  const evidence = bridge?.browserEvidence
  const current = bridge?.devices?.current
  return {
    state, waitingForHandback, online: waitingForHandback || (bridge?.online ?? runtime?.().web ?? false),
    ...evidence,
    accountPending: current?.accountBound === false,
    accountBound: current?.accountBound ?? (current || evidence?.accountVerifiedAt ? true : undefined),
  }
}

export function browserIssue(options:ConsoleOptions) {
  if (options.bridge?.waitingForHandback) return 'Host 在线，用户正在控制 Ego Lite。网页任务已暂停，交还给 Agent 后自动恢复。'
  switch (options.bridge?.state) {
    case 'unavailable': return 'Host 在线，Ego Lite 专用空间不可用，请检查浏览器和空间归属。'
    case 'login': return 'Host 在线，请在专用浏览器中登录 Google。'
    case 'captcha': return 'Host 在线，请本人完成 Google 验证。'
    case 'unusual_traffic': return 'Host 在线，Google 提示异常流量，请等待限制解除。'
    case 'account_mismatch': return 'Host 在线，当前 Google 账号与绑定账号不一致，请切回原账号。'
  }
}

// Shared evidence for the diagram, manual diagnostics and signed report.
// No command, browser operation or remote request is issued by this projection.
export function topology(options:ConsoleOptions, network: TailscaleStatus, adapters: Adapter[],
  https: {status:string, detail:string}, eligible: string[]) {
  const {config,bridge,store} = options
  const cfg = config.current
  const live = options.runtime?.()
  const current = bridge?.devices?.current
  const remote = !!cfg.bridge?.private_origin && !current?.local && cfg.egolite.launch !== 'start'
  const host = browserStatus(options)
  const native = !!live?.primaryLinked
  const site = cfg.bridge?.public_origin ?? cfg.tunnel.public_url
  const health = store.health()
  const installed = adapters.filter(a=>a.status === 'managed' && a.detected === true &&
    (a.host !== 'hermes' || a.pluginEnabled === true) && a.agent && eligible.includes(a.agent))
  const client = network.state !== 'unknown' && network.state !== 'absent'
  const route = host.online && !!current && !current.local
  const verified = !host.accountPending && !!host.accountVerifiedAt && (host.state === 'ready' || host.waitingForHandback)
  const issue = browserIssue(options)
  const browser = host.online && (host.state === 'ready' || host.waitingForHandback ||
    ['login','captcha','unusual_traffic','account_mismatch'].includes(host.state))
  const space = host.state === 'ready' || host.waitingForHandback
  const paired = !!current || (!remote && host.online)
  return {
    developer:[
      row('server','gemux 服务',true,'v'+version+' · 服务运行中',''),
      row('cfg','配置文件',!config.paused && !config.pendingRestart,'已应用当前配置',config.paused?'配置校验未通过':'部分变更等待重启'),
      row('db','SQLite',health.foreign_keys && health.journal_mode === 'wal','WAL 与外键约束已启用','请检查数据库'),
      row('agent','目标 Agent',!!installed.length,installed.map(a=>a.host).join('、')+' · 已核对程序与适配器','尚未核实可委派的客户端和适配器'),
      row('mcp','Agent MCP',live?.northRunning || undefined,'本机 Agent MCP 已监听，实际调用见委派验证','本机 Agent MCP 尚未核实'),
    ],
    network:remote ? [
      row('net','Tailscale 客户端',client || undefined,network.version ?? '已检测到客户端','客户端待核实'),
      row('auth','私网登录',network.state === 'online','开发机已登录','开发机私网未就绪'),
      row('serve','私网 Serve',!!network.serve && !network.serveConflict,'管理端口映射已就绪','未确认管理端口映射'),
      row('route','双端通信',route,'已收到配对设备的认证通信','尚无有效的远程设备心跳'),
    ] : [
      row('local','本机直连',host.online || undefined,'已收到本机通道信号','等待本机通道'),
    ],
    browser:[
      row('host','gemux Host',host.online || (paired ? undefined : false),'设备通道在线','尚未收到有效心跳'),
      row('pair','设备配对',paired,current?.name ?? '本机直连','尚未确认设备配对'),
      row('beat','设备心跳',bridge?.online || undefined,'最近 20 秒内已认证','未观测到有效心跳'),
      row('ego','Ego Lite',browser || live?.browserRunning === true,host.browserVersion ?? '已观测到浏览器','浏览器状态待核实'),
      row('space','专用空间',space, (host.spaceName ?? '专用空间')+(host.waitingForHandback?' · 用户接管':' · Agent 控制'),
        issue ?? '空间归属待核实'),
      row('google','Google 账号',!verified && host.waitingForHandback ? undefined : verified,
        host.waitingForHandback ? '接管前已核验绑定账号，交还后重新核验' : '已核验绑定账号',
        host.accountPending ? '设备已配对，等待首次登录并核验绑定账号' : host.waitingForHandback ? '接管期间不检查账号，交还后重新核验' : issue ?? '账号状态待核实'),
    ],
    gemini:[
      row('tools','MCP 服务',live?.southRunning || undefined,'Gemini MCP 已监听','Gemini MCP 尚未核实'),
      row('url','HTTPS 入口',site ? true : undefined,site ?? '', '未配置 HTTPS 入口'),
      {id:'https',label:'HTTPS 连通性',...https},
      row('link','MCP 工具发现',!!live?.catalogServedAt || native,
        live?.catalogServedAt ? '已响应工具清单请求，无法据此确认 Google 授权' : '已观察到原生调用，工具发现时间未记录',
        '尚无工具发现记录，应用关联待核实'),
      row('claim','原生工具领取',native,'已观察到原生领取成功','尚未观察到原生领取'),
    ],
  }
}
