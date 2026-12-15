import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Config, problem } from '../config/schema.js'
import { privateFile } from '../control-web/credentials.js'

/** Each installation has its own host pairing key. It is never included in a console response. */
export async function configuredBridge(stateDir:string,config:Config) {
  if(!config.bridge) return
  const file=join(stateDir,'bridge-key')
  try {
    await writeFile(file,randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600})
  }catch(e){
    if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e
  }
  const token=(await privateFile(file)).toString().trim()
  if(!/^[a-f0-9]{64}$/.test(token))throw problem('INVALID_BRIDGE_TOKEN')
  return { token, port:config.bridge.port, capacity:config.egolite.max_concurrency, maxTabs:config.egolite.max_tabs }
}
