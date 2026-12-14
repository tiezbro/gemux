import { z } from 'zod'

export const webPreferences = z.strictObject({
  mode: z.enum(['task', 'chat']).optional(),
  model: z.enum(['neon', 'auto', 'hydrogen', 'carbon']).optional(),
  thinking: z.enum(['high', 'default']).optional(),
  allow_chat_fallback: z.boolean().optional(),
})

export type WebPreferences = z.infer<typeof webPreferences>
export type WebOption = Required<Pick<WebPreferences, 'mode' | 'model'>> & { thinking?: 'high' }
export type ResolvedWebPreferences = WebOption & { allow_chat_fallback: boolean }

function reject(code: string): never {
  throw Object.assign(new Error(code), { code })
}

/** Highest priority first. A supplied false or default shadows lower levels. */
export function resolveWebPreferences(...layers: (WebPreferences | undefined)[]): ResolvedWebPreferences {
  const selected: WebPreferences = {}
  for (const layer of layers) {
    if (layer === undefined) continue
    const parsed = webPreferences.safeParse(layer)
    if (!parsed.success) reject('INVALID_WEB_PREFERENCES')
    selected.mode ??= parsed.data.mode
    selected.model ??= parsed.data.model
    selected.thinking ??= parsed.data.thinking
    selected.allow_chat_fallback ??= parsed.data.allow_chat_fallback
  }
  const { mode = 'task', model = 'neon', allow_chat_fallback = false } = selected
  if (selected.thinking === 'high') {
    if (model !== 'neon') reject('INVALID_WEB_PREFERENCES')
    return { mode: 'chat', model, thinking: 'high', allow_chat_fallback }
  }
  return { mode, model, allow_chat_fallback }
}

/** Available tuples must be verified for this account and page before sending. */
export function selectWebPreferences(
  request: ResolvedWebPreferences,
  available: readonly WebOption[],
  phase: 'before_send' | 'sent' | 'unknown',
  canPreserveContext = false,
): ResolvedWebPreferences {
  if (phase !== 'before_send') reject('SEND_UNCONFIRMED')
  const has = (option: WebOption) => available.some(item =>
    item.mode === option.mode && item.model === option.model && item.thinking === option.thinking)
  if (request.thinking === 'high' && (request.mode !== 'chat' || request.model !== 'neon')) {
    reject('INVALID_WEB_PREFERENCES')
  }
  if (has(request)) return request
  if (request.thinking === 'high') reject('MODEL_UNAVAILABLE')
  const fallback = { ...request, model: 'auto' as const }
  if (has(fallback)) return fallback
  if (request.mode === 'task' && request.allow_chat_fallback === true && canPreserveContext === true) {
    const chat = { ...fallback, mode: 'chat' as const }
    if (has(chat)) return chat
  }
  reject('MODEL_UNAVAILABLE')
}
