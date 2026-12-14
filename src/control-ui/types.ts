import type { DelegationState, NextAction } from '../core/states.js'

/** Read-only control data. Authentication and requests belong to the host. */
export interface Health {
  ok: true
}

export interface DelegationStatus {
  delegation_id: string
  status: DelegationState
  owner: 'developer' | 'reviewer' | 'repair' | 'upstream'
  next_action: NextAction
  error?: { code: string }
}
