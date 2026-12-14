import type { NorthInputs } from '../mcp/contracts.js'
import type { Route } from '../sandbox/router.js'
import type { Store } from '../store/repositories.js'
import { fault } from '../store/sqlite.js'
import { signature } from './delivery.js'
import type { JobData, TurnData } from './engine.js'

type Ledger = Store<JobData, TurnData>
type Reset = NorthInputs['reset_session']

export function bindSession(store: Ledger, { identity, tree_id }: Route) {
  return store.bind({ identity, tree_id })
}

/** Reserve the generation now. The scheduler still gates it on all earlier work. */
export function resetSession(store: Ledger, route: Route, request: Reset, digest: string) {
  const page_cleanup = 'not_requested'
  const current = store.current(route.identity)
  if (!current) return { status: 'unchanged', page_cleanup }
  const history = store.delegations().filter(row => !row.data.scope && row.data.identity === route.identity)
  const operation_id = 'reset:' + signature([route.identity, request.operation_id])
  const state = (binding_id: string) => {
    const generation = store.binding(binding_id)!.generation
    const pending = history.some(row =>
      !['completed', 'failed', 'cancelled'].includes(row.status) &&
      store.binding(row.binding_id)!.generation < generation)
    return { status: pending ? 'registered' : 'applied', binding_id, page_cleanup }
  }
  for (const prior of history) {
    const old = store.operation(prior.delegation_id, operation_id)
    if (old) {
      if (old.signature !== digest) throw fault('OPERATION_CONFLICT')
      return state((old.result as { binding_id: string }).binding_id)
    }
  }
  const previous = history.findLast(row => row.binding_id === current.binding_id)
  if (!previous) return { status: 'unchanged', binding_id: current.binding_id, page_cleanup }
  return store.transaction(() => {
    const { delegation_id } = previous
    store.beginOperation({ delegation_id, operation_id, signature: digest, kind: 'reset_session' })
    const { binding_id } = store.reset(current.binding_id, { handoff_summary: request.handoff_summary })
    store.finishOperation(delegation_id, operation_id, { binding_id })
    return state(binding_id)
  })
}
