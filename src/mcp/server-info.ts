import { readFileSync } from 'node:fs'
import type { Implementation } from '@modelcontextprotocol/sdk/types.js'
import { version } from '../version.js'

let icons: Implementation['icons']

// The managed service only carries dist. Use the shipped console logo in
// its build, and embed it so clients need no public asset or connector URL.
export function serverInfo(name: string): Implementation {
  if (!icons) {
    const source = new URL('.', import.meta.url).pathname.endsWith('/mcp/')
    const png = readFileSync(new URL(source ? '../../assets/readme/gemux.png' : './web/gemux.png', import.meta.url))
    icons = [{
      src: 'data:image/png;base64,' + png.toString('base64'),
      mimeType: 'image/png',
      sizes: [`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`],
    }]
  }
  return { name, version, icons }
}
