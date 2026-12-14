import { join } from 'node:path'
import { problem, type Config } from '../config/schema.js'
import { EgoDriver } from './ego.js'

/** The validated state directory is already excluded from every workspace. */
export function launchEgo(config: Config, stateDir: string, interactive = false) {
  const { launch, profile, executable, account, selectors } = config.egolite
  if (launch !== 'start' || !executable || !account) throw problem('BROWSER_CONFIG')
  return EgoDriver.launch({
    profile: join(stateDir, 'egolite-' + (profile ?? 'default')),
    executablePath: executable, account, selectors, headless: !interactive,
  })
}
