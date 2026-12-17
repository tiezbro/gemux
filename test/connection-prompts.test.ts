import { expect, it } from 'vitest'

const { buildPrompt } = await import('../src/control-ui/prompts.js' as string)

it('keeps the three install prompts on their intended devices and hands off only when needed', () => {
  const auto = buildPrompt('auto')
  expect(auto).toContain('两端')
  expect(auto).toContain('另一端')
  expect(auto).toContain('首登')
  expect(auto).toContain('隔离')
  const local = buildPrompt('local')
  expect(local).toContain('本机')
  expect(local).not.toContain('Serve')
  const dev = buildPrompt('dev')
  expect(dev).toContain('Serve')
  expect(dev).toContain('Funnel')
  expect(dev).not.toContain('ego-browser')
  const client = buildPrompt('client')
  expect(client).toContain('ego-browser')
  expect(client).toContain('gemux Host')
  expect(client).not.toContain('Funnel')
})

it('exempts only Gemini from existing tab discard plugins when installing the browser Host', () => {
  for (const key of ['auto', 'local', 'client']) {
    const prompt = buildPrompt(key)
    expect(prompt.match(/gemini\.google\.com/g)).toHaveLength(1)
    expect(prompt).toMatch(/Ego Lite 配置档.*休眠插件.*未安装则跳过/)
    expect(prompt).toContain('仅将 gemini.google.com 自动加入永久不休眠名单')
    expect(prompt).toContain('不重复添加')
    expect(prompt).toContain('保留其他规则和全局节能设置')
    expect(prompt).toContain('保存后重新打开设置核实')
  }
  for (const key of ['dev', 'host', 'browser', 'verify']) {
    expect(buildPrompt(key)).not.toContain('不休眠名单')
  }
})

it('restores network access before host repair and never treats a lost connection as a missing installation', () => {
  const host = { paired: true, online: false }
  const login = buildPrompt('repair', { mode: 'remote', network: { state: 'login' }, host })
  expect(login).toContain('Tailscale')
  expect(login).toContain('登录')
  expect(login).not.toContain('重新配对')
  const offline = buildPrompt('repair', { mode: 'remote', network: { state: 'online' }, host })
  expect(offline).toContain('浏览器电脑')
  expect(offline).toContain('保留原配对')
  expect(offline).not.toContain('未安装')
  const unknown = buildPrompt('repair')
  expect(unknown).toContain('待核实')
  expect(unknown).not.toContain('已连接')
})

it('distinguishes component setup, prior evidence and missing verification without carrying raw data into prompts', () => {
  const raw = 'DO_NOT_COPY'
  const facts = {
    mode: 'remote', error: raw, agent: raw, appMention: raw, primaryLinked: true, managed: true,
    network: { state: raw, dnsName: raw }, host: { paired: true, name: raw, version: raw },
  }
  expect(buildPrompt('agent', facts)).toContain('重载')
  expect(buildPrompt('mcp', facts)).toContain('Agent MCP')
  expect(buildPrompt('gemini', facts)).toContain('历史')
  expect(buildPrompt('browser', facts)).toContain('专用空间')
  for (const key of ['auto', 'local', 'dev', 'client', 'agent', 'mcp', 'network', 'gemini', 'host',
    'browser', 'verify', 'repair', '__proto__', raw]) {
    expect(buildPrompt(key, facts)).not.toContain(raw)
  }
})

it('limits the test handoff to genuine read-only work in a disposable checkout and separates delivery from rendering', () => {
  const prompt = buildPrompt('verify')
  for (const term of ['原会话', '临时 Git 工作树', '只读', 'claim_turn', 'batch_read', 'submit_turn', '收件', '终端显示']) {
    expect(prompt).toContain(term)
  }
  expect(prompt).not.toContain('安装')
})

it('does not ask for private networking or cross-device pairing to restore a local host with a working HTTPS endpoint', () => {
  const local = buildPrompt('repair', { mode: 'local', network: { state: 'stopped' }, tunnel: true,
    host: { online: false, paired: false } })
  expect(local).toContain('本机')
  expect(local).toContain('gemux Host')
  expect(local).not.toMatch(/Tailscale|配对/)
})

it('orders agent setup before startup and requires authorization for changes to a running network', () => {
  for (const key of ['auto', 'dev', 'local']) {
    const text = buildPrompt(key)
    const stages = ['gemux --network-plan', 'gemux --setup DIR --project ROOT --agent omp', '--apply REVISION', '启动 gemux', '--network-apply']
    const offsets = stages.map(stage => text.indexOf(stage))
    expect(offsets.every(i => i >= 0)).toBe(true)
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b))
    expect(text).toContain('--public-origin')
    expect(text).toContain('明确授权')
    expect(text).toContain('--state-dir')
    if (key === 'local') expect(text).not.toMatch(/--remote|--private-origin/)
    else expect(text).toContain('--private-origin')
  }
})

it('uses the local bridge key only on the development machine and resumes a remote Host after login', () => {
  const local = buildPrompt('local')
  expect(local).toContain('state/bridge-key')
  expect(local).not.toContain('--remote auto')
  const remote = buildPrompt('client')
  expect(remote).toContain('bin/gemux-host --setup --space-name NAME --key FILE --remote auto --install-service')
  expect(remote).toContain('node scripts/ego-host.mjs')
  expect(remote).toContain('复跑')
  expect(remote).toContain('交还给 Agent')
  expect(remote).not.toContain('--resume-login')
  expect(remote).not.toContain('gemux-host-connector')
  expect(remote).toContain('当前管理浏览器')
  expect(remote).not.toContain('bin/gemux-host-connector --key FILE')
  expect(remote).toContain('请求号')
  expect(local).not.toContain('gemux-host-connector')
  expect(remote).toContain('本人明确')
  expect(remote).not.toMatch(/bridge-key|--network-apply|--private-origin|--agent omp/)
  expect(buildPrompt('dev')).not.toContain('--install-service')
})

it('guides the installer through live steps and always returns a private report', () => {
  for (const key of ['auto', 'local', 'dev', 'client']) {
    const s = buildPrompt(key)
    for (const text of ['执行计划', 'setup=1', '部署报告', '可点击', '中断']) expect(s).toContain(text)
    if (key !== 'client') expect(s).toContain('gemux --report')
  }
  expect(buildPrompt('verify')).toMatch(/普通文本.*前缀/)
  expect(buildPrompt('verify')).toContain('Token')
})

it('guides the owner through step two and checks all Gemux operations before unattended use', () => {
  for (const key of ['auto', 'client', 'local', 'gemini', 'browser']) {
    const prompt = buildPrompt(key)
    expect(prompt).toContain('第 2 步')
    expect(prompt).toContain('复制 MCP 链接')
    expect(prompt.indexOf('复制 MCP 链接')).toBeLessThan(prompt.indexOf('始终允许'))
  }
  for (const key of ['auto', 'client', 'local', 'dev', 'gemini', 'browser', 'verify']) {
    const prompt = buildPrompt(key)
    for (const label of ['关联应用', 'Gemux', '可执行的操作', '写入/删除', '9 项', '始终允许', '不得代为授权']) {
      expect(prompt).toContain(label)
    }
    expect(prompt.match(/始终允许/g)).toHaveLength(1)
  }
  expect(buildPrompt('network')).not.toContain('始终允许')
})

it('projects only known diagnostic fields and rechecks managed loaders after service install', () => {
  const text = buildPrompt('network',{topology:{network:[{id:'route',status:'blocked',detail:'UNTRUSTED'}]}})
  expect(text).toContain('双端通信')
  expect(text).not.toContain('UNTRUSTED')
  expect(buildPrompt('auto')).toMatch(/adapter=migrate.*revision.*reuse/)
})

it('pairs a fresh remote Host before Google setup and returns control after the separate permissions step', () => {
  for (const key of ['auto','client']) {
    const prompt = buildPrompt(key)
    const order = ['首次远程配对', 'Google 登录', '复制 MCP 链接', '独立核对操作权限', '交还给 Agent', '自动绑定']
      .map(label => prompt.indexOf(label))
    expect(order.every(index => index >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a,b)=>a-b))
    expect(prompt).toContain('换机')
    expect(prompt).toContain('仅交还一次')
    expect(prompt).not.toContain('交还给 Agent」后复跑原命令')
  }
  expect(buildPrompt('local')).not.toContain('首次远程配对')
})

it('respects owner permission choices and separates permission evidence from successful tool calls', () => {
  for (const key of ['auto','client','dev','local','browser','gemini','verify']) {
    const prompt = buildPrompt(key, {primaryLinked:true})
    expect(prompt).toContain('已确认则不重复')
    expect(prompt).toContain('可保留逐次确认')
    expect(prompt).toContain('不证明全部操作已获授权')
    expect(prompt).not.toContain('无人值守必查')
  }
})

it.each(['timeout','checking','unknown'])('does not infer a network fault from HTTPS %s', tunnelStatus => {
  const facts = { mode:'local', network:{state:'stopped'}, primaryLinked:true, tunnel:false, tunnelStatus,
    topology:{gemini:[{id:'https',status:'off'}]} }
  const prompt = buildPrompt('repair', facts)
  expect(prompt).not.toMatch(/请检查开发机的 Tailscale|请核实开发机的 Gemini MCP|HTTPS 连通性/)
  expect(buildPrompt('repair', {...facts,mode:'remote'})).toContain('请检查开发机的 Tailscale')
  expect(buildPrompt('repair', {...facts,network:{state:'online'},tunnelStatus:'failed'})).toContain('请核实开发机的 Gemini MCP')
})
