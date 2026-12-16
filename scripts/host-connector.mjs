#!/usr/bin/env node
// Run interactively on a paired browser machine, never in the resident Host.
// The connector address is handled inside BridgeClient and never printed.
import { parseArgs } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { readRemote } from './host-pair.mjs'

async function main() {
  const { values } = parseArgs({options:{key:{type:'string'},help:{type:'boolean'}}})
  if (values.help || !values.key) {
    console.log('Usage: gemux-host-connector --key PRIVATE_FILE')
    if (!values.help) process.exitCode = 2
    return
  }
  const {token,origin,nodeId} = await readRemote(values.key,'auto')
  const {BridgeClient} = await import('../dist/index.js')
  const client = new BridgeClient({token,url:origin,nodeId,remote:true})
  const {id,device,until} = await client.requestConnector()
  console.log(JSON.stringify({event:'awaiting-approval',id,device,until,
    hint:'请关闭剪贴板同步和历史记录，在连接页的 Gemini MCP 核对请求号与设备后批准。'}))
  while (Date.now() < until) {
    if (await client.copyConnector()) {
      console.log(JSON.stringify({event:'copied',hint:'请仅粘贴到 Gemini 官方关联页面，用完后清除剪贴板。'}))
      return
    }
    await wait(1500)
  }
  throw Object.assign(new Error(),{code:'CONNECTOR_EXPIRED'})
}

main().catch(error=>{
  const code = ['CONNECTOR_UNAVAILABLE','CONNECTOR_BUSY','CONNECTOR_COPY_FAILED','CONNECTOR_EXPIRED',
    'DEVICE_MISMATCH','BRIDGE_AUTH','HOST_UNREACHABLE','PRIVATE_KEY_REQUIRED'].includes(error?.code)
    ? error.code : 'CONNECTOR_UNCONFIRMED'
  console.error(JSON.stringify({event:'error',code}))
  process.exitCode = 1
})
