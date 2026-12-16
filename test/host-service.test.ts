import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'

function fixture(mac = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gemux-host-')))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const home = join(base, 'home')
  const packageDir = join(base, 'package')
  const key = join(base, 'private key')
  for (const dir of [home, join(packageDir,'dist'), join(packageDir,'scripts')]) mkdirSync(dir, { recursive: true })
  for (const file of ['scripts/ego-host.mjs', 'scripts/ego-worker.mjs', 'scripts/host-pair.mjs', 'scripts/host-connector.mjs', 'dist/index.js']) {
    writeFileSync(join(packageDir,file), '')
  }
  writeFileSync(key, 'sensitive-key-material-not-to-be-printed', {mode:0o600})
  writeFileSync(key+'.account', 'b'.repeat(64), {mode:0o600})
  const unit = join(home, mac ? 'Library/LaunchAgents/io.github.tiezbro.gemux-host.plist' : '.config/systemd/user/gemux-host.service')
  const args = ['--space-name', 'Ego & <team> $USER %i "work"', '--key', key]
  return { packageDir, home, key, unit, args, platform: mac ? 'darwin' : 'linux' }
}

test('Host plan does not install, print the pairing file, or require a running manager', async () => {
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fixture()
  const plan = hostService(['plan', ...f.args], f)
  expect(plan).toMatchObject({ installed: false, applied: false, platform: 'linux', transport:'loopback' })
  expect(JSON.stringify(plan)).not.toContain('sensitive-key')
  expect(readdirSync(f.home)).toEqual([])
})

function fakeManager(f: ReturnType<typeof fixture>) {
  const calls: string[] = []
  let loaded = false
  const spawn = (command:string, args:string[]) => {
    const [act] = command === '/usr/bin/systemctl' ? args.slice(1) : args
    calls.push(act)
    if(act === 'enable' || act === 'bootstrap') loaded = true
    if(act === 'disable' || act === 'bootout') loaded = false
    if(act === 'show') return {
      status:0, stdout:loaded
        ? 'FragmentPath='+f.unit+'\nUnitFileState=enabled\nActiveState=active\n'
        : 'LoadState=not-found\n',
    }
    if(act === 'print') return loaded
      ? {status:0, stdout:'\tpath = '+f.unit+'\n\tstate = running\n'}
      : {status:113, stdout:''}
    return {status:0, stdout:''}
  }
  return {...f, spawn, calls}
}

for (const mac of [true,false]) {
  test((mac ? 'launchd':'systemd')+' creates a user service for a paired Host and removes only its managed files',async()=>{
    const { hostService } = await import('../scripts/host-service.mjs' as string)
    const f = fakeManager(fixture(mac))
    const observed = vi.fn(f.spawn)
    const install = () => hostService(['install', ...f.args], f)
    expect(install()).toMatchObject({installed:true, active:true, applied:true})
    const content = readFileSync(f.unit, 'utf8')
    expect(content).toContain('ego-host.mjs')
    expect(content).toContain(f.home+'/.local/bin')
    expect(content).not.toContain('sensitive-key')
    if(mac){
      expect(content).toContain('Ego &amp; &lt;team&gt; $USER %i "work"')
      if(process.platform==='darwin'){
        const lint=spawnSync('/usr/bin/plutil',['-lint','--',f.unit])
        expect(lint.status).toBe(0)
      }
    } else {
      expect(content).toContain('Ego & <team> $$USER %%i \\"work\\"')
      expect(content).toContain('Restart=on-failure')
    }
    expect(install()).toMatchObject({installed:true,applied:false})
    expect(hostService(['status'], f)).toMatchObject({installed:true,active:true})
    expect(hostService(['restart'], {...f,spawn:observed})).toMatchObject({applied:true,active:true})
    if (mac) {
      expect(f.calls).not.toContain('bootout')
      expect(observed.mock.calls.some(([,args]) => args[0]==='kickstart' && args[1]==='-k')).toBe(true)
    } else expect(f.calls).toContain('restart')
    expect(hostService(['uninstall'], f)).toMatchObject({installed:false,active:false})
    expect(existsSync(f.unit)).toBe(false)
    expect(readFileSync(f.key,'utf8')).toContain('sensitive-key')
    expect(hostService(['status'], f)).toMatchObject({installed:false,active:false})
  })
}

test('a tailnet URL binds a single private pairing file without disclosing its token', async()=>{
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fakeManager(fixture())
  rmSync(f.key+'.account')
  const origin='https://work.example.ts.net:8443'
  writeFileSync(f.key,JSON.stringify({origin,token:'a'.repeat(64),account:'b'.repeat(64)}))
  const result=hostService(['install',...f.args,'--remote',origin],f)
  expect(result.transport).toBe('tailscale')
  const content=readFileSync(f.unit,'utf8')
  expect(content).toContain(origin)
  expect(content).toContain('--remote')
  expect(content+JSON.stringify(result)).not.toContain('a'.repeat(64))
})

test('rejects arbitrary remotes, generated arguments and non-private pairing files before service access', async () => {
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fakeManager(fixture())
  const remote = (endpoint:string) => hostService(['plan',...f.args,'--remote',endpoint],f)
  expect(remote('auto')).toMatchObject({transport:'tailscale'})
  for (const endpoint of ['https://web.ts.net:8443','https://peer.net.ts.net:443','https://peer.net.ts.net',
    'https://peer.net.ts.net:8443/', 'https://u@peer.net.ts.net:8443','http://peer.net.ts.net:8443',
    'https://example.org:8443','https://peer.net.ts.net:8443?data=xxx']) {
    expect(() => remote(endpoint)).toThrow('INVALID_REMOTE')
  }
  expect(() => hostService(['install','--key',f.key,'--space-name','ok\nExecStart=/bin/foo'], f)).toThrow('INVALID_SPACE')
  expect(() => hostService(['install',...f.args,'--url','http://localhost:8791'], f)).toThrow('INVALID_BRIDGE_URL')
  chmodSync(f.key,0o644)
  expect(() => remote('auto')).toThrow('PRIVATE_PAIRING_REQUIRED')
  expect(f.calls).toEqual([])
})

test('an unrelated or modified service never gets stopped or overwritten', async () => {
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fakeManager(fixture())
  mkdirSync(dirname(f.unit), {recursive:true})
  const run=(action:string)=>hostService([action,...action==='install'?f.args:[]], f)
  writeFileSync(f.unit,'user owned')
  expect(() =>run('install')).toThrow('SERVICE_CONFLICT')
  expect(readFileSync(f.unit,'utf8')).toBe('user owned')
  rmSync(f.unit)
  run('install')
  f.calls.length=0
  writeFileSync(f.unit,'edited')
  for (const action of ['install','restart','uninstall']) expect(() =>run(action)).toThrow('SERVICE_CHANGED')
  expect(readFileSync(f.unit,'utf8')).toBe('edited')
  expect(f.calls).toEqual([])
})

test('refuses redirected service folders and inactive foreign manager units', async () => {
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fixture()
  const install = () => hostService(['install',...f.args], {
    ...f, spawn: () => ({status:0,stdout:'FragmentPath=/somewhere/else\nActiveState=inactive\n'}),
  })
  const config = join(f.home,'.config')
  symlinkSync(f.packageDir,config)
  expect(install).toThrow('UNSAFE_SERVICE_DIRECTORY')
  rmSync(config)
  expect(install).toThrow('SERVICE_CONFLICT')
  expect(existsSync(f.unit)).toBe(false)
})

test('a failed first activation rolls back unit registration without deleting pairing data', async () => {
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fakeManager(fixture())
  const manager = {
    ...f, spawn:(cmd:string,args:string[])=>args.includes('enable') ? {status:1,stdout:''}:f.spawn(cmd,args),
  }
  expect(() =>hostService(['install',...f.args], manager)).toThrow('SERVICE_MANAGER_FAILED')
  expect(existsSync(f.unit)).toBe(false)
  expect(readFileSync(f.key + '.account','utf8')).toBe('b'.repeat(64))
  expect(hostService(['install',...f.args],f)).toMatchObject({installed:true,active:true})
})

test('CLI usage and parse errors are safe to return to an installation agent', () => {
  const invoke = (...args:string[]) => spawnSync(process.execPath, ['scripts/host-service.mjs', ...args],
    { encoding:'utf8', timeout:5000 })
  const help = invoke('--help')
  expect(help.status).toBe(0)
  expect(help.stdout).toContain('--remote')
  expect(help.stdout).toContain('--space-name')
  const invalid = invoke('install', '--token=DO_NOT_DISPLAY')
  expect(invalid.status).toBe(1)
  expect(invalid.stdout + invalid.stderr).not.toContain('DO_NOT_DISPLAY')
})

for (const mac of [true, false]) {
  test('remote service creates a safe home-directory command that reuses the paired key and survives a second install ' + mac, async () => {
    const { hostService } = await import('../scripts/host-service.mjs' as string)
    const f = fakeManager(fixture(mac))
    const key = join(dirname(f.key), "device's $key")
    writeFileSync(key, 'private-file-contents', {mode:0o600})
    const cmd = join(f.home,'.local/bin/gemux-host-connector')
    const args = ['install','--space-name','demo','--remote','auto','--key',key]
    writeFileSync(join(f.packageDir,'scripts/host-connector.mjs'),
      'if(process.argv.length!==4||process.argv[2]!=="--key"||process.argv[3]!=='+JSON.stringify(key)+')process.exit(17)')
    hostService(args, f)
    expect(existsSync(cmd)).toBe(true)
    const result = spawnSync('/bin/sh',['-c','"$HOME/.local/bin/gemux-host-connector"'],{cwd:f.home,env:{HOME:f.home,PATH:''}})
    expect(result.status).toBe(0)
    expect(readFileSync(cmd,'utf8')).not.toContain('private-file-contents')
    expect(hostService(args,f).applied).toBe(false)
    hostService(['uninstall'],f)
    expect(existsSync(cmd)).toBe(false)
    expect(readFileSync(key,'utf8')).toBe('private-file-contents')
  })
}

test('protects unrelated commands at the remote connector destination',async()=>{
  const { hostService } = await import('../scripts/host-service.mjs' as string)
  const f = fakeManager(fixture())
  const cmd=join(f.home,'.local/bin/gemux-host-connector')
  mkdirSync(dirname(cmd),{recursive:true})
  writeFileSync(cmd,'user command',{mode:0o700})
  expect(()=>hostService(['install',...f.args,'--remote','auto'],f)).toThrow('CONNECTOR_CONFLICT')
  expect(readFileSync(cmd,'utf8')).toBe('user command')
  expect(existsSync(f.unit)).toBe(false)
})

test('macOS waits for asynchronous bootout before confirming uninstall',async()=>{
  const {hostService}=await import('../scripts/host-service.mjs' as string)
  const f=fakeManager(fixture(true))
  hostService(['install',...f.args],f)
  let pending=false
  const spawn=(cmd:string,args:string[])=>{
    if(args[0]==='bootout') pending=true
    else if(pending && args[0]==='print'){
      pending=false
      return {status:0,stdout:'path = '+f.unit+'\nstate = exiting\n'}
    }
    return f.spawn(cmd,args)
  }
  expect(hostService(['uninstall'],{...f,spawn})).toMatchObject({installed:false,loaded:false,active:false})
  expect(f.calls.filter(c=>c==='bootout')).toHaveLength(1)
})
