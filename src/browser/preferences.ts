import { z } from 'zod'

const taskOption = z.strictObject({
  mode: z.literal('task'),
  model: z.enum(['neon', 'auto', 'hydrogen', 'carbon']),
})
export const webPreferences = taskOption.partial()

export type WebPreferences = z.infer<typeof webPreferences>
export type WebOption = z.infer<typeof taskOption>
export type ResolvedWebPreferences = WebOption

export const isTaskOption = (value: unknown): value is WebOption => taskOption.safeParse(value).success

export function sendSelectors(selected: string[], attachment: boolean) {
  return ['account', 'editor', 'appOption', 'appChip', 'send', 'sent', 'blocked', 'active',
    'attachment', 'uploading', ...selected, ...(attachment ? ['fileInput'] : [])]
}

const browserSelectors = new Set([
  ...sendSelectors([], true), 'login', 'approval', 'sentAppChip', 'deleted', 'stop', 'stopped',
  'modeMenu', 'modeTask', 'chooseTask', 'modelMenu',
])
for (const model of ['Neon', 'Auto', 'Carbon', 'Hydrogen']) {
  browserSelectors.add('model' + model)
  browserSelectors.add('choose' + model)
  browserSelectors.add('availableTask' + model)
}

export function validBrowserSelectors(selectors: Record<string, string>) {
  return Object.entries(selectors).every(([key, selector]) => browserSelectors.has(key) && selector.trim())
}

/** A login page can be inspected with fewer selectors than dispatch requires. */
export function defaultSendConfigured(selectors: Record<string, string>, web?: WebPreferences) {
  try {
    const { mode, model } = resolveWebPreferences(web)
    const title = (s: string) => s[0].toUpperCase() + s.slice(1)
    const selected = ['mode' + title(mode), 'model' + title(model)]
    return sendSelectors(selected, false).every(key => !!selectors[key]?.trim())
  } catch {
    return false
  }
}

function reject(code: string): never {
  throw Object.assign(new Error(code), { code })
}

/** Validate every layer, including those shadowed by a per-request override. */
export function resolveWebPreferences(...layers: (WebPreferences | undefined)[]): ResolvedWebPreferences {
  let model: WebOption['model'] | undefined
  for (const layer of layers) {
    if (layer === undefined) continue
    const parsed = webPreferences.safeParse(layer)
    if (!parsed.success) reject('INVALID_WEB_PREFERENCES')
    model ??= parsed.data.model
  }
  return { mode: 'task', model: model ?? 'neon' }
}

/** Auto is a selectable model. A missing selection always stops before send. */
export function selectWebPreferences(
  request: ResolvedWebPreferences,
  available: readonly WebOption[],
  phase: 'before_send' | 'sent' | 'unknown',
): ResolvedWebPreferences {
  if (phase !== 'before_send') reject('SEND_UNCONFIRMED')
  if (!isTaskOption(request)) reject('INVALID_WEB_PREFERENCES')
  if (!available.some(item => isTaskOption(item) && item.model === request.model)) reject('MODEL_UNAVAILABLE')
  return request
}
