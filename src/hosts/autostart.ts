import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { problem } from '../config/schema.js'

const systemctl=promisify(execFile)
export function userUnit() {
  // Only a service installed under this exact unit may change its own boot preference.
  if (process.platform!=='linux'||process.env.GEMUX_USER_UNIT!=='gemux.service') return
  const run=(action:string)=>systemctl('/usr/bin/systemctl',['--user',action,'gemux.service'],{
    timeout:5000,encoding:'utf8',shell:false,maxBuffer:8192,
  })
  const get=async()=>{
    try{return (await run('is-enabled')).stdout.trim()==='enabled'}
    catch(err){
      if((err as {stdout?:string}).stdout?.trim()==='disabled')return false
      throw problem('AUTOSTART_UNAVAILABLE')
    }
  }
  return {get,async set(on:boolean){
    await run(on?'enable':'disable')
    if(await get()!==on)throw problem('AUTOSTART_UNAVAILABLE')
  }}
}
