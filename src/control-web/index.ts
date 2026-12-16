import { createConsoleApi, deploymentSummary, publicStatus, type ConsoleOptions } from '../control/console.js'
import { openConsole } from './server.js'
import { localConnector, type ClipboardWriter } from './connector.js'

export { checkLocalConsole, isConsolePath } from './guard.js'
export type WebConsole = Awaited<ReturnType<typeof startConsole>>

export function startConsole(options: ConsoleOptions & { stateDir: string; writeClipboard?: ClipboardWriter }) {
  return openConsole({
    stateDir: options.stateDir,
    report: {config: () => options.config.current, read: () => deploymentSummary(options)},
    lan: options.config.current.console,
    privateGateway: options.config.current.bridge?.private_origin ? {
      origin: options.config.current.bridge.private_origin,
      port: 8792,
      running: () => options.config.current,
      host: options.bridge?.remote.bind(options.bridge),
    } : undefined,
    status: () => publicStatus(options),
    connector: localConnector(options.config, options.writeClipboard),
    api: createConsoleApi(options),
  })
}
