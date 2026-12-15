// Native Oh My Pi extension. OMP and Pi share most command interfaces, but
// OMP creates the JSONL lazily, sends messages asynchronously, and settles
// an extension turn at agent_end. Keep credentials out of the generated shim.
import { AsyncLocalStorage } from 'node:async_hooks'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Keep the user's actual enabled tools intact for host authority and
// revocation checks. Only the temporary model-facing declarations change.
function takeoverTools(tools) {
  const keep = item => item?.name === 'gemux_takeover'
  return tools.flatMap(tool => {
    if (Array.isArray(tool?.functionDeclarations)) {
      const functions = tool.functionDeclarations.filter(keep)
      return functions.length ? [{ functionDeclarations: functions }] : []
    }
    return keep(tool?.function ?? tool) ? [tool] : []
  })
}

export function asPiExtension(omp) {
  const scope = new AsyncLocalStorage()
  let terminal
  // An OMP tool completion normally triggers another assistant answer. Keep
  // its non-text blocks intact, but never persist a second delivery summary.
  omp.on('assistant_message', ({ message }, ctx) => {
    if (!terminal || terminal.session !== ctx.sessionManager.getSessionId() ||
        message.role !== 'assistant' || message.stopReason !== 'stop' ||
        message.content.some(block => block.type === 'toolCall')) return
    // A completely empty assistant stop triggers OMP's automatic retry.
    const first = message.content.findIndex(block => block.type === 'text')
    return { content: message.content.map((block, i) => block.type !== 'text' ? block :
      { ...block, text: i === first ? terminal.status : '' }) }
  })
  async function enter(ctx, run) {
    const manager = ctx.sessionManager
    const id = manager.getSessionId()
    await manager.ensureOnDisk?.()
    if (manager.getSessionId() !== id || manager !== ctx.sessionManager) throw new Error('gemux: ROUTE_CHANGED')
    return scope.run({ ctx, id }, run)
  }
  return {
    getActiveTools: () => omp.getActiveTools(),
    onUserInput: handler => omp.on('input', handler),
    restrictHandoffTools(active) {
      omp.on('before_provider_request', ({ payload }) => {
        if (!active()) return
        if (Array.isArray(payload?.tools)) return { ...payload, tools: takeoverTools(payload.tools) }
        if (Array.isArray(payload?.config?.tools)) {
          return { ...payload, config: { ...payload.config, tools: takeoverTools(payload.config.tools) } }
        }
      })
    },
    on(event, handler) {
      const callback = ['agent_settled', 'session_shutdown', 'session_tree'].includes(event)
        ? (...args) => { terminal = undefined; return handler(...args) } : handler
      omp.on(event === 'agent_settled' ? 'agent_end' : event, callback)
      if (event === 'session_tree') {
        for (const name of ['session_switch', 'session_clear', 'session_branch']) omp.on(name, callback)
      }
    },
    registerCommand(name, command) {
      omp.registerCommand(name, {
        ...command, handler: (args, ctx) => enter(ctx, () => command.handler(args, ctx)),
      })
    },
    registerTool(tool) {
      omp.registerTool({
        ...tool, loadMode: 'essential',
        renderCall: () => tool.name === 'gemux_takeover' ? 'gemux · 接管' : 'gemux · 委派',
        renderResult: result => result.isError ? 'gemux · 操作未完成' : 'gemux · 已收到响应',
        execute: (id, args, signal, update, ctx) => enter(ctx, async () => {
          const result = await tool.execute(id, args, signal, update, ctx)
          const { delegation_id, status, delivery, error } = result.details ?? {}
          const delivered = args.tool === 'finish_handoff' && status === 'completed' && delivery
          const rejected = status === 'cancelled' && error?.code === 'HANDOFF_CONFLICT' && result.isError
          if (tool.name !== 'gemux_takeover' || !delegation_id || args.delegation_id !== delegation_id ||
              (!delivered && !rejected)) return result
          const session = ctx.sessionManager.getSessionId()
          if (scope.getStore().id !== session) throw new Error('gemux: ROUTE_CHANGED')
          // The verified tool result remains the authority for acknowledgement.
          // This local-only display row never starts a turn or claims displayed.
          if (terminal?.delegation !== delegation_id) {
            terminal = { session, delegation: delegation_id,
              status: rejected ? 'gemux 已拒绝冲突交付。' : 'gemux 已交付。' }
            omp.sendMessage({
              customType: rejected ? 'gemux.conflict' : 'gemux.delivery',
              content: rejected ? result.content[0].text : delivery.body,
              details: { delegation_id }, display: true, excludeFromContext: true,
            }, { triggerTurn: false })
          }
          return { ...result, content: [{ type: 'text', text: rejected
            ? 'HANDOFF_CONFLICT. The host reported the refusal. Stop without any edits or further summary.'
            : 'The host displays the original delivery. Stop without repeating the body or adding any summary.' }] }
        }),
      })
    },
    appendEntry: (name, data) => omp.appendEntry(name, data),
    async sendMessage(message, opts) {
      // A takeover starts a real OMP turn. Do not wait for it from inside
      // the command that OMP is still executing.
      const { ctx, id } = scope.getStore()
      const sending = omp.sendMessage(message, opts)
      if (opts.triggerTurn || ctx.isIdle?.() === false) return
      await sending
      const manager = ctx.sessionManager
      const delegation = message.details?.delegation_id
      if (!delegation) return
      for (let n = 0; n < 100; n++) {
        if (manager.getSessionId() !== id) throw new Error('gemux: ROUTE_CHANGED')
        if (manager.getBranch().some(e => e.type === 'custom_message' && e.customType === message.customType &&
            e.content === message.content && e.details?.delegation_id === delegation)) {
          await manager.flush?.()
          return
        }
        await delay(20)
      }
      throw new Error('gemux: message not confirmed. Check /gemux-resume ' + delegation)
    },
  }
}

export async function registerOmp(omp, options) {
  const { registerPi } = await import('../../dist/index.js')
  registerPi(asPiExtension(omp), options)
}

export default async function install(omp, options = {}) {
  const base = join(homedir(), '.config', 'gemux')
  const { installPiHost } = await import('../../dist/index.js')
  await installPiHost(asPiExtension(omp), {
    agent: 'omp', configPath: join(base, 'gemux.yaml'), envFile: join(base, '.env'), ...options,
  })
}
