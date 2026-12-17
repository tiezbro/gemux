import { button, el, span } from './ui.js'

export function connectorCopy(u, _back, inline = false) {
  const { bridge, tunnel } = u.cfg.running
  const origin = bridge?.public_origin || tunnel.public_url
  const unavailable = !origin?.startsWith('https://') ? '请先在服务主机配置固定 HTTPS 入口。' :
    bridge?.public_origin && tunnel.public_url && bridge.public_origin !== tunnel.public_url ?
      '两个 HTTPS 入口不一致，请先核对配置。' :
    u.cfg.paused || u.cfg.pendingRestart ? '请先完成配置校验及重启。' : ''
  const status = el('span', { class: 'hint', role: 'status' }, unavailable ||
    '链接含密钥，请关闭剪贴板同步与历史记录，仅粘贴到 Gemini 官方页面，用完后清空。')
  const control = button('复制 MCP 链接', copy, 'copy', inline ? 'btn small tint' : 'btn tint',
    { disabled: !!unavailable, 'aria-describedby': 'mcp-tip' })

  async function copy(event) {
    if (!event.isTrusted || unavailable || control.disabled) return
    control.disabled = true
    status.textContent = '正在复制…'
    try {
      const clipboard = navigator.clipboard
      if (!clipboard?.writeText && !clipboard?.write) throw new Error()
      const read = async () => {
        const { link } = await u.request('connector/link', { origin })
        const prefix = origin + '/mcp/'
        if (!control.isConnected || !link?.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(link.slice(prefix.length))) {
          throw new Error()
        }
        return link
      }
      if (clipboard.write && typeof ClipboardItem !== 'undefined') {
        // Start the write inside the click so WebKit preserves user activation.
        const blob = read().then(value => new Blob([value], { type: 'text/plain' }))
        // If permission is denied before the browser reads the item, the
        // outstanding network request may still reject.
        void blob.catch(() => {})
        await clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      } else {
        await clipboard.writeText(await read())
      }
      status.textContent = '已复制 MCP 链接到当前设备。请仅粘贴到 Gemini 官方页面，用完后清空剪贴板。'
    } catch {
      status.textContent = '未能确认复制。请刷新配置，检查浏览器剪贴板权限后重试。'
    } finally {
      control.disabled = false
    }
  }
  return span('', span('mcp-copy', control, el('span', { id: 'mcp-tip', role: 'tooltip' },
    unavailable || origin + '/mcp/••••••', el('br'), '复制到当前设备 · 密钥已隐藏')), status)
}
