import type { HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import type { Config } from '../config/schema.js'
import { bearer, matches } from '../mcp/auth.js'
import { publicResult, toolError } from '../mcp/results.js'
import { id, type ToolHost } from '../mcp/contracts.js'

export function controls(config: () => Config, host: ToolHost) {
  const api = new Hono<{ Bindings: HttpBindings }>()
  const admin = { agent: '$admin', caller: '$admin' }
  api.use('*', async (c, next) => {
    const token = bearer(c.env.incoming)
    if (!token || !matches(token, config().server.admin_token)) return new Response(null, { status: 401 })
    await next()
  })
  api.onError(error => {
    const failure = toolError(error)
    return Response.json(publicResult(failure, config()), {
      status: failure.code === 'FORBIDDEN' ? 403 : failure.code === 'NOT_FOUND' ? 404 : 500,
    })
  })
  api.get('/health', c => c.json({ ok: true }))
  api.get('/status/:id', async c => {
    const job = id.safeParse(c.req.param('id'))
    if (!job.success) return new Response(null, { status: 404 })
    return Response.json(publicResult(await host.status(admin, job.data), config()))
  })
  api.post('/cancel/:id', async c => {
    const job = id.safeParse(c.req.param('id'))
    if (!job.success) return new Response(null, { status: 404 })
    return Response.json(publicResult(await host.cancel(admin, job.data), config()))
  })
  return api
}
