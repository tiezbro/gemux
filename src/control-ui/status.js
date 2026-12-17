import { locale } from './i18n.js'
import { executorNotice } from './ui.js'

export const pendingHttps = data => ['unknown', 'checking', 'timeout'].includes(data.tunnelStatus)
export const needsAttention = (row, data) => row.status !== 'ok' &&
  !(['https', 'tunnel'].includes(row.id) && pendingHttps(data))

// Known server-generated labels and details only. Preserve unknown messages.
const messages = new Map([
  ['gemux 服务', 'gemux service'],
  ['配置文件', 'Configuration file'],
  ['已应用当前配置', 'Current configuration applied'],
  ['配置校验未通过', 'Configuration validation failed'],
  ['部分变更等待重启', 'Some changes require a restart'],
  ['WAL 与外键约束已启用', 'WAL and foreign keys enabled'],
  ['请检查数据库', 'Check the database'],
  ['目标 Agent', 'Target agents'],
  ['尚未核实可委派的客户端和适配器', 'Clients and adapters have not been verified'],
  ['本机 Agent MCP 已监听，实际调用见委派验证', 'Local agent MCP listening. See the delegation test for actual calls.'],
  ['本机 Agent MCP 尚未核实', 'Local agent MCP unverified'],
  ['Tailscale 客户端', 'Tailscale client'],
  ['已检测到客户端', 'Client detected'],
  ['客户端待核实', 'Client unverified'],
  ['私网登录', 'Private network sign-in'],
  ['开发机已登录', 'Development machine signed in'],
  ['开发机私网未就绪', 'Private network unavailable on the development machine'],
  ['私网 Serve', 'Private Serve'],
  ['管理端口映射已就绪', 'Console port mapping ready'],
  ['未确认管理端口映射', 'Console port mapping unconfirmed'],
  ['双端通信', 'Two-way communication'],
  ['已收到配对设备的认证通信', 'Authenticated traffic received from the paired device'],
  ['尚无有效的远程设备心跳', 'No valid remote heartbeat yet'],
  ['本机直连', 'Local connection'],
  ['已收到本机通道信号', 'Local channel detected'],
  ['等待本机通道', 'Waiting for local channel'],
  ['设备通道在线', 'Device channel online'],
  ['尚未收到有效心跳', 'No valid heartbeat yet'],
  ['设备配对', 'Device pairing'],
  ['尚未确认设备配对', 'Pairing unconfirmed'],
  ['设备心跳', 'Device heartbeat'],
  ['最近 20 秒内已认证', 'Authenticated within the last 20 seconds'],
  ['未观测到有效心跳', 'No valid heartbeat observed'],
  ['已观测到浏览器', 'Browser detected'],
  ['浏览器状态待核实', 'Browser status unverified'],
  ['专用空间', 'Dedicated space'],
  ['空间归属待核实', 'Space ownership unverified'],
  ['Google 账号', 'Google account'],
  ['接管前已核验绑定账号，交还后重新核验', 'Linked account verified before takeover. Will check again when control returns.'],
  ['已核验绑定账号', 'Linked account verified'],
  ['设备已配对，等待首次登录并核验绑定账号', 'Device paired. Sign in to verify the linked account.'],
  ['接管期间不检查账号，交还后重新核验', 'Account checks paused until control returns.'],
  ['账号状态待核实', 'Account status unverified'],
  ['MCP 服务', 'MCP service'],
  ['Gemini MCP 已监听', 'Gemini MCP listening'],
  ['Gemini MCP 尚未核实', 'Gemini MCP unverified'],
  ['HTTPS 入口', 'HTTPS endpoint'],
  ['未配置 HTTPS 入口', 'HTTPS endpoint not configured'],
  ['HTTPS 探测超时，暂未确认连通性', 'HTTPS check timed out. Connectivity is unconfirmed.'],
  ['正在检查 HTTPS 入口', 'Checking HTTPS endpoint'],
  ['HTTPS 连通性待核实', 'HTTPS connectivity unconfirmed'],
  ['HTTPS 入口验证失败', 'HTTPS endpoint verification failed'],
  ['HTTPS 连通性', 'HTTPS connectivity'],
  ['已确认请求回到本机服务', 'Request reached the local service'],
  ['入口尚未通过验证', 'Endpoint unverified'],
  ['MCP 工具发现', 'MCP tool discovery'],
  ['已响应工具清单请求，无法据此确认 Google 授权', 'Tool list served. Google authorization remains unverified.'],
  ['已观察到原生调用，工具发现时间未记录', 'Native call observed. Discovery time not recorded.'],
  ['尚无工具发现记录，应用关联待核实', 'No tool discovery recorded. App link unverified.'],
  ['原生工具领取', 'Native tool claim'],
  ['已观察到原生领取成功', 'Successful native claim observed'],
  ['尚未观察到原生领取', 'No native claim observed'],
  ['暂无可核实的记录', 'No verifiable record yet'],
  ['Agent 发起只读委派', 'Agent delegates a read-only task'],
  ['已登记只读网页委派', 'Read-only web task registered'],
  ['Gemini Web 接收任务', 'Gemini Web receives the task'],
  ['由原生领取记录确认任务已到达', 'Native claim confirms task arrival'],
  ['原生 MCP 领取', 'Native MCP claim'],
  ['claim_turn 成功', 'claim_turn succeeded'],
  ['工具实际调用', 'Tool invocation'],
  ['batch_read 成功读取文件，内容需另行比对', 'batch_read read the file. Compare its contents separately.'],
  ['提交结果', 'Submit result'],
  ['原生任务已完成交付', 'Native task delivered'],
  ['原会话收件', 'Original session receives the result'],
  ['上游已确认收到结果', 'Upstream confirmed receipt'],
  ['原终端展示', 'Display in the original terminal'],
  ['上游已确认展示', 'Upstream confirmed display'],
  ['宿主未提供展示回执，请在原终端核实', 'No display receipt from the host. Check the original terminal.'],
  ['等待原会话收件', 'Waiting for the original session to receive the result'],
  ['未找到可信的 cloudflared 可执行文件', 'No trusted cloudflared executable found'],
  ['请核对运行平台、关联域名与隧道配置', 'Check the platform, linked domain and tunnel settings'],
  ['正在启动 cloudflared', 'Starting cloudflared'],
  ['cloudflared 进程已退出，请核对版本与隧道令牌后重启服务', 'cloudflared exited. Check the version and tunnel token, then restart the service.'],
  ['无法启动 cloudflared，请检查安装与访问权限', 'Cannot start cloudflared. Check installation and permissions.'],
  ['cloudflared 进程未运行', 'cloudflared is not running'],
  ['配置校验', 'Configuration validation'],
  ['配置未通过校验，已暂停新委派', 'Invalid configuration. New delegations paused.'],
  ['请检查状态目录与数据库', 'Check the state directory and database'],
  ['上游范围', 'Upstream access'],
  ['网页通道', 'Web channel'],
  ['内置驱动缺少默认模式的发件选择器，请核对 egolite.selectors。', 'Default send selector missing from the built-in driver. Check egolite.selectors.'],
  ['已接入网页调度通道，登录与应用关联单独核验', 'Web channel connected. Verify sign-in and app linking separately.'],
  ['网页调度通道未连接', 'Web channel disconnected'],
  ['浏览器实例', 'Browser instance'],
  ['等待实际委派唤醒', 'Waiting for a task to start the browser'],
  ['内置实例已启动', 'Built-in browser started'],
  ['浏览器实例和标签页数量待核实', 'Browser instance and tab count unverified'],
  ['应用关联与原生领取', 'App link and native claim'],
  ['已观察到原生领取成功。当前登录状态仍由专用浏览器核实', 'Native claim observed. Check the current sign-in in the dedicated browser.'],
  ['尚未确认原生领取。请本人在专用浏览器中核实登录和应用关联', 'Native claim unconfirmed. Check sign-in and app linking in the dedicated browser.'],
  ['应用提及名和工具清单', 'App mention and tool list'],
  ['执行器', 'Executor'],
  ['执行器已连接，每次调用仍需核验', 'Executor connected. Verify each call separately.'],
  ['尚未连接执行器', 'Executor disconnected'],
  ['已确认 HTTPS 入口可回到本机南向服务', 'HTTPS endpoint reaches the local Gemini MCP service'],
  ['未配置公开入口', 'Public endpoint not configured'],
  ['未确认 HTTPS 入口能回到本机南向服务', 'HTTPS route to the local Gemini MCP service unconfirmed'],
  ['最近委派的交付记录', 'Recent delivery records'],
])

export function statusText(value) {
  if (typeof value !== 'string' || locale !== 'en') return value
  if (messages.has(value)) return messages.get(value)

  const pair = value.match(/^(.+) · (.+)$/)
  if (pair) {
    const [, name, detail] = pair
    if (detail === '服务运行中') return name + ' · Service running'
    if (detail === '已核对程序与适配器') return name.replaceAll('、', ', ') + ' · Clients and adapters verified'
    if (detail === '用户接管' || detail === 'Agent 控制') {
      const space = name === '专用空间' ? 'Dedicated space' : name
      return space + (detail === '用户接管' ? ' · User control' : ' · Agent control')
    }
    if (name.startsWith('https://') && messages.has(detail)) return name + ' · ' + messages.get(detail)
  }
  return executorNotice(value)
    .replace(/^(\d+) 个原生 Agent 已开放委派，其中 (\d+) 个继承当前工作树权限。客户端安装和实际可用权限需另行核验。$/,
      'Native agents enabled for delegation: $1. Inheriting worktree permissions: $2. Verify client installation and effective permissions separately.')
    .replace(/^已观测到 (\d+) 个受管业务标签页$/, 'Managed task tabs observed: $1')
    .replace(/^(.+) · 服务定义了 (\d+) 项工具，实际可用范围逐单核对$/, '$1 · $2 tools defined. Check availability per task.')
    .replace(/^(\d+) 份交付回执，宿主确认收件 (\d+) 份，确认展示 (\d+) 份$/, 'Delivery receipts: $1 · Host confirmed: $2 · Display confirmed: $3')
}
