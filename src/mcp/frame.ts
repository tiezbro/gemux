import type { IncomingMessage } from 'node:http'

const limit = 16 * 1024 * 1024

function tooLarge() {
  return new Response(null, { status: 413, headers: { connection: 'close' } })
}

/** Bound the wire bytes even for chunked, malformed and non-POST requests. */
export async function readFrame(request: IncomingMessage) {
  if (Number(request.headers['content-length']) > limit) return tooLarge()
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength
    if (size > limit) return tooLarge()
    chunks.push(chunk)
  }
  if (request.method !== 'POST') return { parsedBody: undefined }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
    return { parsedBody: JSON.parse(text) as unknown }
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 })
  }
}
