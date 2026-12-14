// Load once in a trusted Pi host after building gemux. The credential belongs
// to the host, not the model, tool schema, project, or child shells.
import { createPiNorth, registerPi } from '../../dist/index.js'

export default function gemux(pi) {
  const token = process.env.GEMUX_PI_TOKEN
  delete process.env.GEMUX_PI_TOKEN
  if (!token) throw new Error('gemux: missing dedicated Pi host credential')
  const agent = 'pi'
  const north = createPiNorth({ agent, token })
  registerPi(pi, { agent, north })
}
