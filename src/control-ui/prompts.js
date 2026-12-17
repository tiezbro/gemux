import { pendingHttps, needsAttention } from './status.js'
import { t } from './i18n.js'
import { button, el, field, note, select, unit } from './ui.js'

const install = { auto: t('全自动', 'Automatic'), local: t('本机一体', 'All-in-one'), dev: t('开发端', 'Dev machine'), client: t('浏览器端', 'Browser computer') }
const modules = { network: 'Tailscale', host: 'gemux Host', agent: 'Agent', mcp: 'Agent MCP', browser: 'Ego Lite', gemini: 'Gemini MCP', repair: t('连接', 'Connections') }
const source = t('官方仓库 https://github.com/tiezbro/gemux\n核验发行包来源、校验值和本机 --help。命令或平台不支持时只完成可行的准备，报告缺项并给出接续 Prompt。', 'Official repository https://github.com/tiezbro/gemux\nVerify release source, checksum and local --help. If commands or platforms are unsupported, prepare only what is possible, report gaps and give a continuation prompt.')
const safety = t('请先复核当前环境，在授权范围内复用兼容组件，变更前备份，只补缺项。本人登录或授权时打开官方页面交给我。请勿在聊天里索取或输出密码、令牌、Cookie、完整 MCP 地址或真实文件内容。', 'Recheck the environment first. Reuse compatible components within scope, back up before changes and fill only gaps. Hand official sign-in and authorization pages to me. Never request or print passwords, tokens, cookies, full MCP URLs or real file contents in chat.')
const report = t('最后按实测列出组件版本、私有管理入口、已验证项、待处理项和下一步。', 'Report observed component versions, private console URL, verified results, outstanding items and next steps.')
const tailscale = t('检查 Tailscale 服务、版本和登录，确有需要且缺失时从 https://tailscale.com/download 安装。', 'Check Tailscale service, version and sign-in. Install from https://tailscale.com/download only if needed and missing. ')
const plan = t('开发机复用或安装 gemux。', 'Reuse or install gemux on the dev machine. ') + tailscale + t('运行 gemux --network-plan，已有配置时附 --config FILE --env-file FILE。保留现有 HTTPS 入口，勿覆盖冲突规则。', 'Run gemux --network-plan with --config FILE --env-file FILE for existing settings. Preserve HTTPS endpoints and avoid overwriting conflicting rules.')
const service = t('自动识别工作树 ROOT 和树外私有目录 DIR。对已获准继承宿主权限的 OMP 先预览 gemux --setup DIR --project ROOT --agent omp，Hermes 改用 --agent hermes。其他客户端按对应指南接入。', 'Detect worktree ROOT and private DIR outside it. For OMP authorized to inherit host permissions, preview gemux --setup DIR --project ROOT --agent omp. Use --agent hermes for Hermes. Follow client guides for others.')
const apply = t('核对预览，仅在无冲突且已授权时以相同参数追加 --apply REVISION，替换为本次返回的 revision。复用或启动 gemux 用户服务，安装用户服务后，使用相同参数重新预览 --setup；若 adapter=migrate，核对迁移范围，用新的 revision 执行 --apply，复跑确认 adapter=reuse 后再重载。核实客户端重载与 Agent MCP。新装先让我在登录页选择界面语言，再引导使用 admin 和初始密码 888888 申请首登，本人必须改密；核对本人浏览器显示的设备码后，在开发机用 gemux --approve-setup DEVICE_ID --state-dir DIR/state 确认。保留既有密码。', 'Review the preview. Only if authorized and conflict-free, append --apply REVISION to the same arguments using the returned revision. Reuse or start the gemux user service. After service installation, preview --setup again with the same arguments. For adapter=migrate, check scope, run --apply with the new revision and confirm adapter=reuse on another preview before reloading. Verify client reload and Agent MCP. For a new installation, let me choose the language on the sign-in page, then request first sign-in with admin and initial password 888888. I must change it myself. Match the device code in my browser before approving on the dev machine with gemux --approve-setup DEVICE_ID --state-dir DIR/state. Preserve existing passwords.')
const mapping = t('确认服务运行并获明确授权后按需执行 gemux --network-apply public --config FILE --state-dir DIR/state --env-file FILE，参数取自实际服务。核实映射回读及 HTTPS 可达性。仅公开 Gemini MCP，后台、Agent MCP 和 Host 保持私有。', 'After verifying service operation and obtaining explicit authorization, run gemux --network-apply public --config FILE --state-dir DIR/state --env-file FILE as needed using actual service arguments. Verify mapping readback and HTTPS access. Expose only Gemini MCP. Keep the console, Agent MCP and Host private. ')
const devSetup = [plan, service, t('预览时附 --public-origin HTTPS_ORIGIN。远程时还需 --private-origin PRIVATE_ORIGIN，取开发机的私有 Serve 来源（8443）。缺少已有公网入口时按计划选同机 Funnel 来源（443）。', 'Add --public-origin HTTPS_ORIGIN to the preview. For remote access add --private-origin PRIVATE_ORIGIN using the dev machine private Serve origin (8443). If no public endpoint exists, use the planned Funnel origin on the same machine (443).'),
  apply, mapping + t('仅启用私有 Serve 时将 public 换为 private，两者都需要且均已获准时用 both。', 'For private Serve only, replace public with private. Use both if both are required and authorized.')]
const hostSetup = [
  t('检查 Ego Lite 和 ego-browser，缺失时从 https://lite.ego.app/ 安装并完成首次引导。优先复用兼容的 gemux Host，使用自带运行时的 bin/gemux-host 或在匹配版本的包中用 node scripts/ego-host.mjs 替代。NAME 取专用空间名。', 'Check Ego Lite and ego-browser. Install missing components from https://lite.ego.app/ and complete onboarding. Reuse a compatible gemux Host where possible. Use bin/gemux-host with its bundled runtime or node scripts/ego-host.mjs from a matching package. NAME is the dedicated space name.'),
  t('在 gemux Host 使用的 Ego Lite 配置档中检测标签页休眠插件（如 Auto Tab Discard）。未安装则跳过。对每个已安装的插件，仅将 gemini.google.com 自动加入永久不休眠名单，已有则不重复添加。保留其他规则和全局节能设置。保存后重新打开设置核实，无法配置或核实时报告原因并继续安装。', 'Check the Ego Lite profile used by gemux Host for tab sleep extensions such as Auto Tab Discard. Skip if absent. For each installed extension add only gemini.google.com to its permanent exclusion list unless present. Preserve other rules and global energy settings. Reopen settings to verify after saving. Report any inability to configure or verify and continue installation.'),
]
const localHost = t('本机运行 bin/gemux-host --setup --space-name NAME --key DIR/state/bridge-key --install-service，使用本机已有密钥的绝对路径。', 'Run bin/gemux-host --setup --space-name NAME --key DIR/state/bridge-key --install-service locally with the absolute path of the existing local key.')
const localResume = t('仅本机适用。若在初始化时提示登录且命令退出，由本人处理后交还空间，按提示复跑原命令。无需远程设备配对。', 'Local only. If setup exits requesting sign-in, let me sign in and return the space, then rerun the command as prompted. No remote pairing needed.')
const returned = t('如本人接管了空间，完成上述步骤后在 Ego Lite 点击「交还给 Agent」，等待账号核验和调度恢复。', 'If I take over the space, have me click “Return to Agent” in Ego Lite after those steps. Wait for account verification and scheduling to resume.')
const remoteHost = t('远程时，', 'For remote setup, ') + tailscale + t('在浏览器电脑运行 bin/gemux-host --setup --space-name NAME --key FILE --remote auto --install-service。FILE 是自有私有目录（0700）内设备文件的绝对路径。首次需使用新文件名，后续复用，不得复制开发机密钥。', 'Run bin/gemux-host --setup --space-name NAME --key FILE --remote auto --install-service on the browser computer. FILE is the absolute path of a device file inside an owned private directory (0700). Use a new filename the first time, then reuse it. Never copy the dev machine key. ')
const pair = t('在获准私网中发现开发机。多目标时用 --discover 列出候选，请我选择后替换 auto。支持延后账号绑定的首次远程配对，先在 5 分钟内核对请求号和设备指纹，获授权后确认配对并核实 Host 心跳，再处理 Google 登录。超时先复核配对状态。', 'Discover the dev machine on the authorized private network. If multiple candidates exist, list them with --discover and replace auto after I choose. For first remote pairing with deferred account binding, match request ID and fingerprint within 5 minutes. Approve only with authorization, verify Host heartbeat, then handle Google sign-in. Recheck pairing status first after timeout.')
const resume = t('仅远程适用。保留已有绑定。旧服务端或换机时，如需预先验证原账号，按提示由本人登录，交还后仅在初始化命令退出并提示时复跑。换机不得覆盖原绑定或自行撤销旧设备。', 'Remote only. Preserve existing bindings. On older servers or replacements requiring original account verification, let me sign in as prompted. After handback, rerun setup only if it exited and requested it. Never overwrite bindings or revoke old devices on your own.')
const browser = t('检查专用空间和 Google 登录。需要时由本人在 Ego Lite 接管并登录，不要代为操作。复用已关联的应用。如需关联，先关闭剪贴板历史和同步。引导我在「连接 → Gemini MCP → 自定义应用」第 2 步点击「复制 MCP 链接」，链接仅复制到当前管理浏览器所在设备，建议在运行 Ego Lite 的电脑上打开管理页。由本人在 Gemini 官方页面粘贴、核实域名和工具后确认关联，再清空剪贴板。不要读取剪贴板。', 'Check the dedicated space and Google sign-in. Let me take control in Ego Lite and sign in myself if needed. Reuse the linked app. If linking is needed, disable clipboard history and sync first. Guide me to click “Copy MCP link” in step 2 of Connections → Gemini MCP → Custom app. The link goes only to the device with the console browser, so open the console on the Ego Lite computer if possible. I must paste on the official Gemini page, verify domain and tools, confirm linking and clear the clipboard. Do not read the clipboard.')
const associate = t('如已接管，登录、关联及权限核对完成后，由本人明确在 Ego Lite 点击「交还给 Agent」。若首次远程配对返回 awaitingAccount=true，仅交还一次，等待常驻 Host 自动绑定并恢复，不要再跑初始化或重新配对。核实账号、心跳和网页调度。', 'After takeover, sign-in, linking and permission review, have me explicitly click “Return to Agent” in Ego Lite. If first remote pairing returns awaitingAccount=true, return control once and wait for the resident Host to bind and resume automatically. Do not repeat setup or pairing. Verify the account, heartbeat and web scheduling.')
const permissions = t('独立核对操作权限。本次会话中本人已确认则不重复询问。否则请本人在 Gemini「关联应用 → Gemux → 可执行的操作 → 写入/删除」核对域名和工具（当前 9 项，以实际为准）。可保留逐次确认，仅在本人信任并希望减少提示时选择「始终允许」。不得代为授权或强制修改。匿名 tools/list 仅证明工具发现。关联或单次调用成功均不证明全部操作已获授权。报告中区分本人确认的选择与未核实状态。', 'Review action permissions separately. If I confirmed them this session, do not ask again. Otherwise have me check the domain and tools in Gemini Connected Apps → Gemux → Available actions → Write/Delete (currently 9, use the live list). Keep individual confirmation unless I trust the app and want fewer prompts, in which case I may choose “Always allow”. Never grant on my behalf or force changes. Anonymous tools/list proves only discovery. Linking or one successful call cannot prove all actions are authorized. Distinguish my confirmed choice from unverified status in the report.')
const trial = t('先核实适配器已加载及当前委派方式，在隔离工作树准备随机 probe.txt，然后仅授予委派只读权限。自动委派时在原会话直接输入普通文本“请仅读取 probe.txt 并逐字返回首行”，不要添加命令前缀。只支持或只获准手动委派时用 /gemux --readonly，并标注自动委派未验证。', 'Verify adapter loading and current delegation mode first. Prepare a randomized probe.txt in an isolated worktree and grant read-only delegation only. For auto delegation type plain text “Read only probe.txt and return the first line verbatim” in the original session with no command prefix. If only manual delegation is supported or authorized, use /gemux --readonly and mark auto delegation unverified. ')
const verify = t('两端就绪后，先打开 /?page=overview&setup=1&focus=task。', 'When both ends are ready, first open /?page=overview&setup=1&focus=task. ') + trial +
  t('勿在消息中透露答案。分别核对原生领取、文件比对、原会话收件、可观测时的终端展示和上游模型调用。Token 用量无证据时标为未核实。', 'Do not reveal the answer in the message. Verify native claim, file comparison, original session receipt, observable terminal display and upstream model calls separately. Mark token usage unverified without evidence.')
const progress = t('先用 Agent 原生执行计划列出适用步骤（环境、初始化、网络、首登、Agent、Host、配对、登录、关联、权限核对、交还、验证、报告），不支持时使用待办清单。每步核实后更新，登录和授权标为等待本人操作。', 'Use the native agent plan or a checklist for applicable steps (environment, initialization, network, first sign-in, Agent, Host, pairing, login, linking, permission review, handback, test, report). Update after each verified step. Mark sign-in and authorization as waiting for me. ')
const visual = t('按实际管理地址拼接路径，可访问后在用户电脑打开 /?page=connect&setup=1&focus=agent，随执行步骤在同一标签切换 focus 为 network、host、browser、gemini、verify。无法操作该电脑时提供可点击的私有链接。', 'Use the actual console origin. Once reachable, open /?page=connect&setup=1&focus=agent on my computer. In the same tab change focus to network, host, browser, gemini and verify as you proceed. If unable to operate that computer, provide clickable private links.')
const handback = t('无论成功、失败或中断，都在原会话主动输出部署报告。优先给出可点击的常规后台链接和访问条件，缺失时说明原因。列出管理员及首登说明、版本、委派方式、日常用法、实测结果和待办。程序不读取 Google 权限偏好，按本次会话补充本人确认的权限选择，无证据填未核实。不得输出凭据。', 'Always provide a deployment report in the original session, including failure or interruption. Lead with a clickable regular console link and access conditions, or explain why missing. Include admin and first sign-in instructions, versions, delegation mode, daily use, test results and pending items. The program cannot read Google permission preferences. Add only choices I confirmed this session, otherwise mark unverified. Never print credentials.')
const installReport = t('开发机执行 gemux --report --config FILE --env-file FILE --state-dir DIR/state，核对 managementUrl。远程优先使用开发机 Tailscale 私网地址，勿给远程用户回环地址。打开 /?page=connect&focus=report。', 'Run gemux --report --config FILE --env-file FILE --state-dir DIR/state on the dev machine and verify managementUrl. Prefer the dev machine Tailscale address remotely. Never give remote users loopback addresses. Open /?page=connect&focus=report. ') + handback

const installs = {
  auto: [t('请自动判断本机或远程开发，检查两端执行权限，安装并配置 gemux。', 'Detect local or remote development, verify permissions on both ends, install and configure gemux.'), ...devSetup,
    t('若无权操作另一端，先完成本端，再生成仅含剩余步骤的另一端安装 Prompt。', 'If the other end is outside scope, finish this end first and provide a prompt covering only remaining steps for the other end.'),
    ...hostSetup, t('仅执行匹配的本机或远程步骤。', 'Follow only the applicable local or remote steps. ') + localHost, remoteHost + pair, localResume, resume, browser, permissions, associate, verify],
  local: [t('请在本机完成 gemux 一体化安装。', 'Install gemux on this computer in all-in-one mode.'), plan, service, t('预览时附 --public-origin HTTPS_ORIGIN，复用现有入口。只有需要 Funnel 时才应用公网映射。', 'Preview with --public-origin HTTPS_ORIGIN and reuse existing endpoints. Apply public mapping only if Funnel is needed.'),
    apply, mapping, ...hostSetup, localHost, localResume, browser, permissions, returned, verify],
  dev: [t('请仅配置 gemux 远程开发主机。', 'Configure only the remote gemux dev machine.'), ...devSetup, t('浏览器设备未就绪时提供浏览器端接续 Prompt。', 'If the browser device is not ready, provide a continuation prompt for it.'), permissions, verify],
  client: [t('请仅在 Ego Lite 电脑上配置 gemux Host。无需安装完整服务端。', 'Configure only gemux Host on the Ego Lite computer. No full server installation needed.'), ...hostSetup,
    remoteHost, pair, resume, browser, permissions, associate, t('打开私有管理页，交由开发端完成隔离委派验证。', 'Open the private console and let the dev machine complete the isolated delegation test.')],
}

const networkSteps = {
  login: t('上次检测到开发机的 Tailscale 需要登录。复核登录状态，引导我完成官方授权。', 'Tailscale on the dev machine previously required sign-in. Check again and guide me through official authorization.'),
  stopped: t('上次检测到开发机的 Tailscale 服务已停止。检查已安装的服务并按需启动。', 'Tailscale on the dev machine was stopped. Check the installed service and start it as needed.'),
  absent: t('上次未发现开发机的 Tailscale。先核实安装位置及必要性，确有需要再安装。', 'Tailscale on the dev machine was missing. Verify installation path and need before installing.'),
  online: t('上次检测到开发机的 Tailscale 在线。继续核实目标服务的可达性和访问权限。', 'Tailscale on the dev machine was online. Verify target service access and permissions.'),
}

function repairKey(facts) {
  const state = facts.network?.state
  const needsNetwork = facts.mode === 'remote' || (!pendingHttps(facts) && facts.tunnel !== true)
  if (needsNetwork && (state === 'login' || state === 'stopped' || (state === 'absent' && facts.mode === 'remote'))) return 'network'
  if (needsNetwork && facts.topology?.network?.some(row => row.id !== 'local' && row.status !== 'ok')) return 'network'
  if (facts.host?.online === false) return 'host'
  if (facts.web === false) return 'browser'
  if ((!pendingHttps(facts) && facts.tunnel === false) || facts.primaryLinked === false) return 'gemini'
  return 'repair'
}

function repairSteps(key, facts) {
  const state = facts.network?.state
  switch (key) {
    case 'agent':
      return [t('请检查开发机的 Agent 连接。', 'Check the agent connection on the dev machine.'), facts.managed === true ?
        t('曾检测到受管配置，先核实目标适配器是否已加载。', 'Managed settings detected previously. Verify the target adapter loaded first.') : t('先只读嗅探本体与适配器，区分未安装、配置不可读及冲突。', 'Detect the client and adapter read-only. Distinguish absence, unreadable settings and conflicts.'),
        t('仅为获准的客户端修复缺项，保留已有 MCP 条目，核实重载和实际工具调用。', 'Fix only gaps for authorized clients. Preserve existing MCP entries and verify reload and actual tool calls.')]
    case 'mcp':
      return [t('请核实开发机本地的 Agent MCP。', 'Verify local Agent MCP on the dev machine.'), t('检查 gemux 服务、回环监听、当前客户端独立凭据及适配器加载状态。不要开放公网访问。', 'Check gemux service, loopback listener, dedicated client credentials and adapter loading. Keep private.'),
        t('从原会话核实可用工具，分别记录发现、实际委派和收件证据。', 'Verify tools in the original session. Record discovery, actual delegation and receipt separately.')]
    case 'gemini':
      return [t('请核实开发机的 Gemini MCP 入口。', 'Verify the Gemini MCP endpoint on the dev machine.'), facts.tunnel === true ?
        t('上次 HTTPS 检查通过，请复用原入口并重新检查。', 'The previous HTTPS check passed. Reuse and recheck the endpoint.') : t('公网连通性待核实。检查原有 HTTPS 入口与证书，不因短暂中断更换地址。', 'Public access unverified. Check the existing HTTPS endpoint and certificate. Keep the URL during brief outages.'),
        facts.primaryLinked === true ? t('历史上有过原生领取记录，仍需核对当前应用关联。', 'Past native claims observed. Recheck the current app link.') :
          t('核实专用空间的应用关联及提及名，区分公网可达与原生领取。', 'Check the app link and mention in the dedicated space. Distinguish public access from native claims.'), browser, permissions, returned, verify]
    case 'browser':
      return [t('请在浏览器电脑上核查 Ego Lite。', 'Check Ego Lite on the browser computer.'), facts.web === true ?
        t('曾检测到网页执行通道，继续检查实际页面控制和登录状态。', 'Web channel detected previously. Verify actual page control and sign-in.') : t('先确认用户会话、浏览器与 ego-browser 是否可用。', 'Check the user session, browser and ego-browser first.'),
        t('保护原标签页、草稿及已有聊天，勿重复投递。', 'Preserve existing tabs, drafts and chats. Avoid duplicate delivery.'), browser, permissions, returned]
    case 'network':
      return [t('请检查开发机的 Tailscale 连接。', 'Check Tailscale connectivity on the dev machine.'), typeof state === 'string' && Object.hasOwn(networkSteps, state) ?
        networkSteps[state] : t('网络状态待核实。检查服务、版本及登录状态。', 'Network unverified. Check service, version and sign-in.'),
        t('保留网络策略和已有域名，复查私网连接及公网工具入口。', 'Keep network policies and existing domains. Recheck private connectivity and public tool endpoint.')]
    case 'host':
      if (facts.mode === 'local') return [t('请检查本机 gemux Host。', 'Check local gemux Host.'), t('检查用户会话、自启服务与本机通信，保留原有配置。核实心跳与专用空间控制。', 'Check user session, autostart and local communication. Preserve settings. Verify heartbeat and dedicated space control.')]
      return [t('请在浏览器电脑上检查 gemux Host 服务。', 'Check gemux Host service on the browser computer.'), facts.host?.paired === true ?
        t('保留原配对，先核实当前用户会话、后台服务和网络。', 'Keep pairing. Check user session, background service and network first.') : t('若尚未配对，先确认目标设备及所需权限。', 'If unpaired, verify target device and permissions first.'),
        t('仅在版本不兼容时等待在途任务收尾再升级。检查服务心跳和实际浏览器控制能力。', 'Upgrade only for incompatible versions after in-flight tasks finish. Verify heartbeat and browser control.')]
    default:
      return [t('请诊断 gemux 连接。', 'Diagnose gemux connectivity.'), t('故障原因待核实。依次检查本机服务、网络、浏览器和工具调用。仅修复已确认的故障并复查。', 'Cause unknown. Check local service, network, browser and tool calls in order. Repair only confirmed issues and recheck.')]
  }
}

// The clipboard is an instruction boundary. Never interpolate diagnostic text,
// hostnames, task contents, paths, identifiers or other configuration values.
export function buildPrompt(key, facts = {}) {
  if (key === 'verify') return [
    t('请在获准的开发机上仅验证 gemux 只读委派，不修改服务配置或业务文件。', 'Test only read-only gemux delegation on the authorized dev machine. Leave service settings and project files untouched.'),
    permissions,
    t('1. 使用专门的临时 Git 工作树及其中的原生 Agent 会话。勿把答案放入委派消息。', '1. Use a dedicated temporary Git worktree and a native agent session there. Never include the answer in the delegation.'),
    '2. ' + trial + t(' 无法隔离时报告阻塞原因，勿改用业务目录。', 'Report isolation blockers instead of using project directories.'),
    t('3. 核实 claim_turn、batch_read、submit_turn 的真实记录，比对返回值。不要用模拟结果或上游代读代替。', '3. Verify actual claim_turn, batch_read and submit_turn records and compare results. Do not substitute mock results or upstream reads.'),
    t('4. 分别报告文件比对、原会话收件、终端显示（可选）、上游推理调用和 Token 用量的证据，未观察到的结果标记为未知。只清理本次创建的临时数据，不输出密钥或完整 MCP 地址。', '4. Report evidence separately for file comparison, original session receipt, terminal display (optional), upstream inference calls and token usage. Mark unobserved results unknown. Clean up only temporary data you created. Never print secrets or full MCP URLs.'),
  ].join('\n')
  const [goal, ...steps] = Object.hasOwn(installs, key) ? installs[key] : repairSteps(key === 'repair' ? repairKey(facts) : key, facts)
  const installing = Object.hasOwn(installs, key)
  const planSteps = [...steps]
  if (!installing) {
    // Only include static names of failed checks. Never copy server-provided text.
    const section = { agent:'developer', mcp:'developer', network:'network', browser:'browser',
      host:'browser', gemini:'gemini' }[key]
    const names = new Map(Object.entries({
      server:t('服务', 'Service'), cfg:t('配置校验', 'Configuration validation'), db:'SQLite', agent:t('目标 Agent 接入', 'Target agent access'), mcp:t('本机通信', 'Local communication'),
      net:t('Tailscale 客户端', 'Tailscale client'), auth:t('私网登录', 'Private sign-in'), serve:t('私网 Serve', 'Private Serve'), route:t('双端通信', 'Device link'), local:t('本机直连', 'Local link'),
      host:t('Host 服务', 'Host service'), pair:t('配对', 'Pair'), beat:t('心跳', 'Heartbeat'), ego:'Ego Lite', space:t('专用空间', 'Dedicated space'), google:t('Google 登录', 'Google sign-in'),
      tools:t('MCP 服务', 'MCP service'), url:t('公开域名', 'Public domain'), https:t('HTTPS 连通性', 'HTTPS access'), link:t('应用关联', 'App link'), claim:t('原生领取', 'Native claim'),
    }))
    const checks = section ? facts.topology?.[section] ?? [] : Object.values(facts.topology ?? {}).flat()
    const failed = checks.filter(row => needsAttention(row, facts)).map(row => names.get(row.id)).filter(Boolean)
    if (failed.length) planSteps.unshift(t('上次检测中待核实的项目有', 'Previous checks to review: ') + failed.join(t('、', ', ')) + t('。先复查当前状态，勿据此直接更改配置。', '. Recheck current state before changing anything.'))
    if (facts.host?.waitingForHandback) planSteps.unshift(t('用户正在控制专用空间，勿操作其页面或催促提前交还。', 'The user controls the dedicated space. Do not operate their pages or rush handback.'))
  }
  if (installing) {
    planSteps.unshift(progress + (key === 'client' ? '' : t('新装默认自动委派，先说明哪些普通输入会交给 Gemini Web。升级保留原策略，避免在安装会话中误触发委派。', 'New installations default to auto delegation. Explain which plain text goes to Gemini Web first. Preserve existing policies on upgrade. Avoid unintended delegation in the setup session.')))
    planSteps.splice(key === 'client' ? 1 : planSteps.indexOf(apply) + 2, 0, visual)
  }
  const finish = !installing ? report : key === 'client' ? handback : installReport
  return [goal, source, safety, '', ...planSteps.map((s, i) => (i + 1) + '. ' + s), '', finish].join('\n')
}

export function promptGuide(u, key = 'auto') {
  const data = u.data || {}
  const facts = {
    ...data.connections, topology:data.topology, primaryLinked: data.primaryLinked, tunnel: data.tunnel, tunnelStatus:data.tunnelStatus, web: data.web,
    managed: u.hostSnapshot?.hosts?.some(item => item.status === 'managed'),
  }
  const setup = Object.hasOwn(install, key)
  const test = key === 'verify'
  const title = key === 'client' ? t('浏览器端安装 Prompt', 'Browser setup prompt') : setup ? t('安装 Prompt', 'Setup prompt') :
    test ? t('测试委派', 'Test delegation') : key === 'agent' ? 'Agent Prompt' : (modules[key] || t('连接', 'Connections')) + t(' · 修复 Prompt', ' · Repair prompt')
  const prompt = el('textarea', { readonly: true, rows: 11, spellcheck: 'false' }, buildPrompt(key, facts))
  const status = el('p', { class: 'note', role: 'status' }, test ?
    t('复制后交给开发机上的 Agent 执行。此页面不会派单或更改验证记录。', 'Copy to the agent on the dev machine. This page neither dispatches tasks nor changes verification records.') : t('复制给能操作目标设备的 Agent。仅复制说明，不会自动执行。', 'Copy instructions to an agent with access to the target device. Nothing runs automatically.'))
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt.value)
      status.textContent = t('已复制。请在对应设备的 Agent 会话中粘贴。', 'Copied. Paste into the agent session on the target device.')
    } catch {
      prompt.focus()
      prompt.select()
      status.textContent = t('已选中 Prompt，请按 ⌘C 或 Ctrl+C 复制。', 'Prompt selected. Press ⌘C or Ctrl+C to copy.')
    }
  }
  u.dialog(title, [
    setup && unit(t('安装范围', 'Setup scope'), t('全自动会先识别环境和两端操作权限。', 'Automatic checks the environment and permissions on both ends first.'),
      select(t('安装范围', 'Setup scope'), Object.entries(install), key, value => promptGuide(u, value))),
    field('Agent Prompt', prompt),
    status,
    !setup && !test && note(t('状态来自最近一次检测。操作前请复查，保留现有配置。', 'Status reflects the last check. Recheck before acting and keep existing settings.')),
  ], [button(t('完成', 'Done'), u.close), button(t('复制 Prompt', 'Copy prompt'), copy, 'copy', 'btn main')], { wide: true })
}
