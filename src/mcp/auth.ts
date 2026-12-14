import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Config } from '../config/schema.js'

export function bearer(request: IncomingMessage) {
  const values = request.headersDistinct.authorization
  if (values?.length !== 1) return undefined
  return /^Bearer ([!-~]{1,4096})$/i.exec(values[0])?.[1]
}

export function matches(token: string, expected: string) {
  const actual = Buffer.from(token)
  const wanted = Buffer.from(expected)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

export function agentFor(config: Config, token: string) {
  return config.upstream_agents.find(agent => matches(token, agent.token))
}
