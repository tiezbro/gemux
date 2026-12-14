import type { EgoSend } from './ego.js'
import type { ResolvedWebPreferences } from './preferences.js'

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
  resolveExecutor?(request: Request): Promise<string | undefined>
  stop?(wake: Wake): Promise<void> | void
  probeStage?(key: {
    delegation_id: string
    stage_id: string
    binding_id: string
  }): Promise<'active' | 'stopped' | 'unknown'>
  probe?(wake: Wake): Promise<'active' | 'stopped' | 'unknown'>
}
