import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

function python(code: string) {
  return execFileSync('python3', ['-I', '-B', '-c', [
    'from runpy import run_path',
    'from types import SimpleNamespace',
    "p=run_path(" + JSON.stringify(resolve('examples/hermes/__init__.py')) + ")",
    'cmd={}',
    "p['register'](SimpleNamespace(register_command=lambda name, handler, **kw:cmd.update({name:handler})))",
    code,
  ].join('\n')], { encoding: 'utf8' }).trim()
}

test('Hermes registers manual native commands and refuses an unbound caller before connecting', () => {
  const result = python(`
import json
print(json.dumps([sorted(cmd),cmd["gemux"]("--json --exec do it")]))
`)
  const [commands, error] = JSON.parse(result)
  expect(commands).toEqual(['gemux', 'gemux-answer', 'gemux-archive', 'gemux-finish',
    'gemux-resume', 'gemux-status', 'gemux-takeover', 'gemux-unarchive'])
  expect(JSON.parse(error).error.code).toBe('NO_LOCAL_SESSION')
})

test('Hermes limits requests to real tools and keeps session, trigger, owner and mode out of task metadata', () => {
  const result = python(`
import json
parse=p["parse_request"]
modes=["readonly","patch","exec"]
first=parse("gemux", '--patch --spec {"plan":{"version":1}, "verify_presets":["lint"]} -- Work in place', modes)
for args,rights in [('--exec no',["readonly"]),('--spec {"session_id":"other"} do',modes),
                    ('--spec {"modes":["exec"]} do',modes),('--spec {"action":"resume"} do',modes)]:
    try: parse("gemux",args,rights)
    except p["Refusal"]: pass
    else: raise Exception("injection accepted")
print(json.dumps([first,parse("gemux-takeover","a claim_turn {}",modes),parse("gemux-finish","a checked body",modes)]))
`)
  const [start, claim, finish] = JSON.parse(result)
  expect(start).toMatchObject({ mode: 'patch', prompt: 'Work in place', plan: { version: 1 }, verify_presets: ['lint'] })
  expect(claim).toEqual({ delegation_id: 'a', action: 'takeover', tool: 'claim_turn', args: {} })
  expect(finish).toEqual({ delegation_id: 'a', action: 'finish_handoff', body: 'checked body' })
})

test('Hermes gates writes separately from execution and validates exact delivered bytes', () => {
  const output = python(`
f=p["tool_modes"]
assert f(["read_file","patch","terminal"])==["readonly","patch","exec"]
assert f(["read_file"])==["readonly"]
assert f(["read_file","terminal"])==["readonly","exec"]
d={"body":"abc","bytes":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}
p["verify_delivery"](d)
for field,value in [("body","abd"),("bytes",2)]:
    try: p["verify_delivery"]({**d,field:value})
    except p["Refusal"]: pass
    else: raise Exception("corruption accepted")
print("verified")
`)
  expect(output).toBe('verified')
})

test('Hermes follows committed archive and actual reopen events only for a matching native route', () => {
  const result = python(`
import sys,json,os
ctx=SimpleNamespace(register_command=lambda *a,**kw:None,register_hook=lambda name,cb:hooks.update({name:cb}))
hooks,events={},[]
row=SimpleNamespace(session_id='local',archived=True,cwd=os.getcwd())
actor=dict(agent='hermes',session_id='local',caller='hermes-'+p['digest']('local'),cwd=row.cwd,
           branch_id=p['digest']('route'),modes=['readonly'],trigger='auto',delegation_id='daily')
saved=SimpleNamespace(role='user',display_metadata=p['request_meta'](actor))
store=SimpleNamespace(sessions=SimpleNamespace(get=lambda sid:row if sid=='local' else None),
    messages=SimpleNamespace(read_transcript=lambda sid:[saved]),close=lambda:None)
sys.modules['persistence_assembly']=SimpleNamespace(open_persistence=lambda scope:store,profile_scope=lambda:None)
def send(a,q,*files):
    assert a==actor
    events.append(q['action'])
    return {'status':q['action']+'d'}
p['register'].__globals__['call_north']=send
p['register'](ctx)
assert p['parse_request']('gemux-unarchive','daily',[])=={'action':'unarchive','delegation_id':'daily'}
hooks['on_session_delete'](session_id='local',reason='delete')
hooks['on_session_open'](session_id='local',platform='cli',reason='resume')
assert events==[]
hooks['on_session_delete'](session_id='local',deleted_ids=['local','local','unknown'],reason='archive')
row.archived=False
hooks['on_session_delete'](session_id='local',reason='archive')
hooks['on_session_open'](session_id='local',platform='cli',reason='resume')
row.cwd='/'
hooks['on_session_open'](session_id='local',platform='cli',reason='resume')
print(json.dumps(events))
`)
  expect(JSON.parse(result)).toEqual(['archive', 'unarchive'])
})

test('Hermes honors registration defaults only for agents without an explicit mode', () => {
  const result = python(`
import tempfile, json, pathlib, sys
sys.modules['hermes_yaml'] = SimpleNamespace(safe_load=json.loads)
with tempfile.TemporaryDirectory() as root:
    path = pathlib.Path(root)/'gemux.yaml'
    agent = dict(id='hermes', type='native', adapter='stdio', policy_source='host')
    def active(server, **override):
        path.write_text(json.dumps(dict(server=server, upstream_agents=[dict(agent, **override)])))
        return p['auto_enabled'](path, 'hermes')
    print(json.dumps([active(dict(delegation='auto')),
                      active(dict(default_delegation='auto')),
                      active(dict(default_delegation='off'), delegation='auto'),
                      active(dict(default_delegation='auto'), delegation='manual'),
                      active(dict(default_delegation='auto', delegation='off'))]))
`)
  expect(JSON.parse(result)).toEqual([false, true, true, false, false])
})

test('Hermes consumes a local admitted user turn once when auto is enabled and confirms the real assistant row', () => {
  const result = python(`
import os,sys,tempfile,json,pathlib
N=SimpleNamespace
tmp=tempfile.TemporaryDirectory()
path=pathlib.Path(tmp.name)/'gemux.yaml'
path.write_text(json.dumps({'upstream_agents':[dict(id='hermes',type='native',adapter='stdio',policy_source='host',delegation='manual')]}))
cwd=os.getcwd()
hooks,mid,records,actions={},{},[],[]
ctx=N(session_cwd=lambda:cwd,register_command=lambda *a,**kw:None,
      register_hook=lambda n,f:hooks.update({n:f}),register_middleware=lambda n,f:mid.update({n:f}),
      turn_origin=lambda:None,fork_origin=lambda:'')
src=object()
policy=N(cwd=cwd,safe_mode=False,source='cli',terminal_json='{}',config=lambda *a,**k:{})
live=N(route='primary',source=src)
owner=N(sessions={'s':live})
admission=N(status='started',target_session_id='s',request_id='cli',admission_id='stable',payload={'text':'修复文件'})
session=N(session_id='s',archived=False,cwd=cwd)
def annotate(sid,*,role,content,display_kind,display_metadata):
    assert sid=='s' and records[-1].role==role and records[-1].content==content
    records[-1].display_metadata=display_metadata
    return True
store=N(sessions=N(get=lambda sid:session),messages=N(read_transcript=lambda sid:tuple(records),
    set_latest_matching_message_display_kind=annotate),close=lambda:None,
    admissions=N(list=lambda **kw:[admission]))
sys.modules.update({
 'hermes_yaml':N(safe_load=json.loads),
 'gateway.run':N(_gateway_runner_ref=lambda:object()),
 'gateway.session_context':N(bound_session_key=lambda:'primary',
    bound_session_env=lambda k: {'HERMES_SESSION_PLATFORM':'local','HERMES_SESSION_ID':'s','HERMES_SESSION_CHAT_ID':'s'}.get(k,'')),
 'gateway.session_authorities':N(active_authority=lambda runner:owner),
 'gateway.session_persistence':N(authority_persistence=lambda a:store),
 'gateway.session_operator':N(is_viewer_input=lambda row:'local_automation_v1' not in row['payload']),
 'gateway.session_policy':N(active_policy=lambda:N(**vars(policy)),policy_for_source=lambda runner,source:policy,
                           terminal_uses_host_cwd=lambda cfg:True),
 'gateway.session_local_inventory':N(_policy_tools=lambda *a:([],[{'function':{'name':'read_file'}}])),
 'persistence_assembly':N(open_persistence=lambda scope:store,profile_scope=lambda:None),
 'persistence.conversation.messages':N(NewMessage=N,DelegationDelivery=N),
})
def send(actor,req,*files):
    assert actor['trigger']=='auto' and actor['session_id']=='s' and actor['branch_id']==p['digest']('primary')
    assert req['delegation_id']==actor['delegation_id']
    actions.append(req.get('action','delegate'))
    if 'action' not in req:assert req['prompt']=='修复文件'
    return dict(status='completed',delegation_id=req['delegation_id'],
                delivery=dict(body='已修复',bytes=9,sha256=p['digest']('已修复')))
p['register'].__globals__['call_north']=send
p['register'](ctx,config_path=path)
def execute(sid='s'):
    return mid['llm_execution'](next_call=lambda:'normal',session_id=sid,turn_id='a',
         api_call_count=1,api_mode='chat_completions',request={'messages':[{'role':'system','content':'private'}]})
def flushed():hooks['on_session_end'](session_id='s',turn_id='a',completed=True,failed=False,interrupted=False)
assert execute()=='normal'
path.write_text(path.read_text().replace('"manual"','"auto"'))
assert execute('other')=='normal'
cfg=path.read_text()
for change in ({'pause_new':True},{'enabled':False},{'delegation':'off'},{'delegation':False}):
    path.write_text(json.dumps(dict(json.loads(cfg),server=change)))
    assert execute()=='normal'
path.write_text(cfg)
ctx._manager=N(_middleware={'llm_execution':[mid['llm_execution'],lambda:None]})
assert execute()=='normal'
ctx._manager._middleware['llm_execution'].pop()
admission.payload={'text':'/gemux do'}
assert execute()=='normal'
admission.payload={'text':'notice','local_automation_v1':{}}
assert execute()=='normal'
admission.payload={'text':'修复文件'}
token=p['_grant'].set(object())
assert execute()=='normal'
p['_grant'].reset(token)
records.append(N(role='user',content='修复文件',display_kind=None,display_metadata={'keep':True}))
assert execute().choices[0].message.content=='已修复'
assert execute().choices[0].message.content=='已修复'
assert records[0].display_metadata['keep'] and records[0].display_metadata['gemux_route']['trigger']=='auto'
assert actions==['delegate']
records.append(N(role='assistant',content='已修复',display_kind=None,display_metadata={'keep':True}))
flushed()
flushed()
assert records[-1].display_metadata['keep'] and records[-1].display_metadata['delegation_id']==records[0].display_metadata['gemux_request']
tmp.cleanup()
print(json.dumps(actions))
`)
  expect(JSON.parse(result)).toEqual(['delegate', 'acknowledge'])
})

test('Hermes honours the gateway tool inventory after platform drops and refuses remote working directories', () => {
  const output = python(`
import os,sys
ctx=SimpleNamespace(session_cwd=os.getcwd)
policy=SimpleNamespace(cwd=os.getcwd(),safe_mode=False,source='cli',terminal_json='{}',
    config=lambda *a,**k:{},current_toolsets=lambda cfg:['file','terminal'])
sys.modules.update({
    'gateway.run':SimpleNamespace(_gateway_runner_ref=lambda:object()),
    'gateway.session_authorities':SimpleNamespace(active_authority=lambda runner:object()),
    'gateway.session_policy':SimpleNamespace(policy_for_source=lambda runner,source:policy,
        terminal_uses_host_cwd=lambda t:t.get('TERMINAL_ENV','local')=='local'),
    'gateway.session_local_inventory':SimpleNamespace(_policy_tools=lambda *a:([],[{'function':{'name':'read_file'}}])),
    'tools.toolsets':SimpleNamespace(resolve_toolset=lambda group:['read_file','patch','terminal']),
})
def current(): return p['session_actor'](ctx,"x","s",object(),"hermes")
assert current()['modes']==['readonly']
policy.terminal_json='{"TERMINAL_ENV":"ssh"}'
try: current()
except p['Refusal'] as exc: print(exc)
`)
  expect(output).toBe('REMOTE_WORKSPACE')
})

test('Hermes exposes no usable recovery grant to other sessions or ordinary commands', () => {
  const result = python(`
import json
tools={}
ctx=SimpleNamespace(register_command=lambda *a,**k:None,
                    register_tool=lambda **k:tools.update({k["name"]:k}))
p["register"](ctx)
tool=tools["gemux_takeover"]
print(json.dumps([tool["schema"]["name"],json.loads(tool["handler"]({"tool":"claim_turn","args":{}},session_id="other"))]))
`)
  expect(JSON.parse(result)).toEqual(['gemux_takeover', { error: 'NO_ACTIVE_HANDOFF' }])
})

test('Hermes only starts a session-bound native continuation for a verified upstream grant', () => {
  const result = python(`
import json
session={"session_id":"session","delegation_id":"op"}
wait={"status":"waiting","owner":"upstream","next_action":"handoff_required","delegation_id":"op",
      "handoff":{"applied":["a"],"completed":["a"]}}
calls=[]
def north(q):
    calls.append(q)
    assert q['delegation_id']=='op'
    if q['action']=='finish_handoff':return {"status":"completed","delivery":{"body":"ok"}}
    if q['tool']=='claim_turn':return {"takeover_result":{"role":"upstream","capabilities":{"tools":["batch_read","safe_patch","submit_turn"],"submit_actions":["verify"]}}}
    return {"takeover_result":{"accepted":True}}
def model(grant):
    tool=p['takeover_tool']
    def call(toolname,args,sid="session"):
        return json.loads(tool({"tool":toolname,"args":args},session_id=sid))
    assert call("batch_read",{},"wrong")["error"]=="NO_ACTIVE_HANDOFF"
    assert "error" in call("terminal",{})
    assert "error" in call("batch_read",{"turn_id":"alien"})
    assert "error" in call("safe_patch",{"step_id":"a"})
    call("batch_read",{"items":[{"path":"pending"}]})
    call("submit_turn",{"action":"verify"})
    call("finish_handoff",{"body":"ok"})
    assert "error" in call("batch_read",{})
    return "ordinary output ignored"
recover=p["continue_handoff"]
direct={"status":"completed","delivery":{"body":"direct"}}
assert recover(direct,session,north,model)==direct
reply=recover(wait,session,north,model)
print(json.dumps([reply["status"],[q.get("tool",q["action"]) for q in calls]]))
`)
  expect(JSON.parse(result)).toEqual(['completed', ['claim_turn','batch_read','submit_turn','finish_handoff']])
})

test('Hermes refuses peer conflicts on the original grant and never turns model prose into a write', () => {
  const output = python(`
import json
actor={"session_id":"sid","delegation_id":"d"}
wait={"status":"waiting","owner":"upstream","next_action":"handoff_required","delegation_id":"d",
      "handoff":{"conflicts":["src/a.ts"]}}
events=[]
def send(req):
    events.append(req.get('tool',req['action']))
    if req.get('tool')=='claim_turn': return {'takeover_result':{'role':'upstream','capabilities':{'tools':['safe_patch','submit_turn','batch_read']}}}
    if req['action']=='reject_conflict':return {'delegation_id':'d','status':'cancelled'}
    if req.get('tool')=='submit_turn' and req['args']['action']=='verify':return {'error':{'code':'HANDOFF_CONFLICT'}}
    if req.get('tool')=='batch_read':return {'takeover_result':{'items':[]}}
    raise Exception('unexpected write')
def recover(grant):
    invoke=lambda name,args:json.loads(p['takeover_tool']({"tool":name,"args":args},session_id="sid"))
    assert invoke("safe_patch",{"step_id":"b"})["error"]=="HANDOFF_CONFLICT"
    assert invoke("finish_handoff",{"body":"unsafe"})["error"]=="HANDOFF_CONFLICT"
    invoke("batch_read",{"items":[{"path":"src/a.ts"}]})
    invoke("refuse_conflict",{})
r=p["continue_handoff"](wait,actor,send,recover)
print(json.dumps([r["status"],r["error"]["code"],events]))
`)
  expect(JSON.parse(output)).toEqual(['cancelled','HANDOFF_CONFLICT',['claim_turn','batch_read','submit_turn','reject_conflict']])
})

test('the original Hermes model is restricted to the native takeover tool and plaintext cannot finish', () => {
  const output = python(`
import sys,json
actor={"session_id":"s","cwd":"/project","delegation_id":"d"}
reply={"status":"waiting","owner":"upstream","next_action":"handoff_required","delegation_id":"d"}
calls=[]
def send(req):
    calls.append(req["tool"])
    return {"takeover_result":{"role":"upstream","capabilities":{"tools":["claim_turn"]}}}
policy=SimpleNamespace(max_turns=None,run_budget_seconds=None,platform='cli')
class Agent:
    def __init__(self,**kw):
        assert kw['session_id']=='s' and kw['enabled_toolsets']==[] and kw['cwd']=='/project'
        self.tools=[]
        self.session_id=kw["session_id"]
    def release_clients(self):
        assert self._end_session_on_close is False
        calls.append("released-clients-only")
    def run_conversation(self,**kw):
        assert self.valid_tool_names=={'gemux_takeover'}
        assert self.tools[0]["function"]["name"]=="gemux_takeover"
        assert kw['conversation_history']==[]
        calls.append("native-run")
        return {"final_response":'{"tool":"finish_handoff","args":{"body":"untrusted"}}'}
sys.modules.update({
 'gateway.run':SimpleNamespace(_gateway_runner_ref=lambda:object()),
 'gateway.session_policy':SimpleNamespace(policy_for_source=lambda *a:policy),
 'gateway.run_turn_prepare':SimpleNamespace(_resolve_policy_agent_runtime=lambda *a,**kw:("original-model",{})),
 'hermes_cli.plugins':SimpleNamespace(set_thread_tool_whitelist=lambda a:None,clear_thread_tool_whitelist=lambda:None),
 'run_agent':SimpleNamespace(AIAgent=Agent),
})
store=SimpleNamespace(messages=SimpleNamespace(read_conversation=lambda sid:[]))
r=p['continue_handoff'](reply,actor,send,lambda grant:p["recover_model"](grant,actor,object(),"session-key",store))
print(json.dumps([calls,r['status'],r['error']['code']]))
`)
  expect(JSON.parse(output)).toEqual([['claim_turn','native-run','released-clients-only'],'waiting','TAKEOVER_UNFINISHED'])
})

test('Hermes uses the updated verification grant for caller-only checks and refuses failed checks', () => {
  const result = python(`
import json
actor={'session_id':'daily','delegation_id':'d'}
wait={'status':'waiting','owner':'upstream','next_action':'handoff_required','delegation_id':'d'}
ready={'role':'upstream','capabilities':{'tools':['submit_turn'],'submit_actions':['verify']}}
checks=['device','local']
verified={'accepted':True,'pending_acceptance':checks,'capabilities':{'tools':['scoped_exec'],
          'manual_presets':checks,'verification':'passed'}}
def check(need_verify,failed=False):
    events=[]
    def send(req):
        op=req.get('tool',req['action'])
        events.append(op)
        if op=='claim_turn':return {'takeover_result':ready if need_verify else dict(verified,role='upstream')}
        if op=='submit_turn':return {'takeover_result':verified}
        if op=='scoped_exec':
            preset=req['args']['preset']
            return {'takeover_result':{'pending_acceptance':checks if failed else checks[checks.index(preset)+1:],
                                      'status':'failed' if failed else 'passed'}}
        if op=='finish_handoff':return {'status':'completed','delivery':{'body':'ok'}}
        raise Exception('unexpected')
    def recover(g):
        if need_verify:g.invoke({'tool':'submit_turn','args':{'action':'verify'}})
        def rejected(tool,**args):
            try:r=g.invoke({'tool':tool,'args':args})
            except p['Refusal']:return
            assert r.get('error')
        rejected('finish_handoff',body='all passed')
        rejected('scoped_exec',preset='local')
        rejected('scoped_exec',preset='device',target='x')
        g.invoke({'tool':'scoped_exec','args':{'preset':'device'}})
        if failed:
            rejected('finish_handoff',body='all passed')
            return
        rejected('scoped_exec',preset='device')
        g.invoke({'tool':'scoped_exec','args':{'preset':'local'}})
        g.invoke({'tool':'finish_handoff','args':{'body':'ok'}})
    result=p['continue_handoff'](wait,actor,send,recover)
    assert result['status']==('waiting' if failed else 'completed')
    return events
print(json.dumps([check(False),check(True),check(False,True)]))
`)
  expect(JSON.parse(result)).toEqual([
    ['claim_turn','scoped_exec','scoped_exec','finish_handoff'],
    ['claim_turn','submit_turn','scoped_exec','scoped_exec','finish_handoff'],
    ['claim_turn','scoped_exec'],
  ])
})

test('a read-only caller gets one native completion reminder after real reads, never a textual auto-commit', () => {
  const result=python(`
import json
session={"session_id":"s","delegation_id":"op"}
wait={"status":"waiting","owner":"upstream","next_action":"handoff_required","delegation_id":"op"}
def trial(mode, finish):
    calls=[]
    def north(q):
        calls.append(q.get("tool",q["action"]))
        if q['action']=='finish_handoff':return {"status":"completed","delivery":{"body":q['body']}}
        if q['tool']=='claim_turn':return {"takeover_result":{"role":"upstream","mode":mode,"capabilities":{"tools":["batch_read"]}}}
        return {"takeover_result":{"items":[{"path":"a","text":"expected"}]}}
    def model(grant):
        if not getattr(grant,'reminder',False):
            grant.invoke({"tool":"batch_read","args":{"items":[{"path":"a"}]}})
            return "untrusted plain answer"
        calls.append("reminder")
        if finish:grant.invoke({"tool":"finish_handoff","args":{"body":"verified"}})
    reply=p['continue_handoff'](wait,session,north,model)
    return [reply["status"],calls]
print(json.dumps([trial('readonly',True),trial('readonly',False),trial('patch',True)]))
`)
  expect(JSON.parse(result)).toEqual([
    ['completed',['claim_turn','batch_read','reminder','finish_handoff']],
    ['waiting',['claim_turn','batch_read','reminder']],
    ['waiting',['claim_turn','batch_read']],
  ])
})
