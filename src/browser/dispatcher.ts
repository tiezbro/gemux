import type { EgoSend } from './ego.js'
import type { ResolvedWebPreferences } from './preferences.js'
import type { Workspace } from '../config/schema.js'
import type { BoundCheck } from '../gatekeeper/host-check.js'

/** Ephemeral credentials are delivered to exactly one executor. Never log this object. */
export interface Wake {
  stage_id?: string
  turn_id: string
  executor: string
  delegation_id: string
  role: 'developer' | 'reviewer' | 'repair'
  binding_id: string
  deadline: number
}

export interface WebContext {
  preferences: ResolvedWebPreferences
  appMention: string
  authorize(): Promise<void>
  attachments?: () => Promise<EgoSend['attachments']>
}

export interface TurnDispatcher {
  dispatch(wake: Wake, context?: WebContext): Promise<void> | void
  /** Retire an already committed delivery without requesting cancellation. */
  finish?(wake: Wake): Promise<void> | void
  archive?(binding: string): Promise<void>
  unarchive?(binding: string): Promise<void>
  readonly capacity?: number
  readonly nativeDelivery?: boolean
  verification?(workspace: Workspace): BoundCheck | null | undefined
  /** A native wake is usable only after its exact target and sent message have been confirmed. */
  nativeCall?(wake: Wake, tool: string, args: Record<string, unknown>, invoke: () => Promise<unknown>): Promise<unknown>
  resolveExecutor?(request: Request): Promise<string | undefined>
  stop?(wake: Wake): Promise<void> | void
  probeStage?(key: {
    delegation_id: string
    stage_id: string
    binding_id: string
  }): Promise<'active' | 'stopped' | 'unknown'>
  probe?(wake: Wake): Promise<'active' | 'stopped' | 'unknown'>
}
