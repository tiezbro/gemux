import type { JobData, TurnData } from '../core/engine.js'
import type { Store } from '../store/repositories.js'

// Use one delegation and its final native turn. Never join a prior task's
// successful read to a later delivery or infer a read from a successful reply.
export function verificationLoop(store: Store<JobData, TurnData>, recent = store.recentDelegations()) {
  const row = recent.find(r => r.data.mode === 'readonly' && r.data.web)
  const id = row?.delegation_id
  const turn = row ? store.turns(row.delegation_id).at(-1) : undefined
  const native = turn && turn.data.native_delivery && turn.data.claimed
  const delivered = native && turn.status === 'done' && row?.status === 'completed' && !row.data.handoff
  const receipt = delivered && row?.data.delivery
  const step = (label: string, verified: unknown, detail: string, missing = '暂无可核实的记录') => ({
    label, status: verified ? 'ok' : 'unknown', detail: verified ? detail : missing,
  })
  return { id, received: !!(receipt && receipt.host_received), steps: [
    step('Agent 发起只读委派', row, '已登记只读网页委派'),
    step('Gemini Web 接收任务', native, '由原生领取记录确认任务已到达'),
    step('原生 MCP 领取', native, 'claim_turn 成功'),
    step('工具实际调用', native && turn.data.nativeRead, 'batch_read 成功读取文件，内容需另行比对'),
    step('提交结果', receipt, '原生任务已完成交付'),
    step('原会话收件', receipt && receipt.host_received, '上游已确认收到结果'),
    step('原终端展示', receipt && receipt.host_received && receipt.displayed, '上游已确认展示',
      receipt && receipt.host_received ? '宿主未提供展示回执，请在原终端核实' : '等待原会话收件'),
  ] }
}
