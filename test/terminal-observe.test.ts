import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

// Exercise real SQLite reads with a deterministic, read-only terminal boundary.
const observer = resolve('scripts/acceptance/terminal-observe.py')
function observe(patch: object = {}) {
  const script = String.raw`
import hashlib, json, os, runpy, sqlite3, sys, tempfile
from pathlib import Path
from unittest.mock import patch
from contextlib import redirect_stdout
from io import StringIO
options = json.load(sys.stdin)
body = options.get('body', '已交付 14/14，保留标点。')
def sha(t): return hashlib.sha256(t.encode()).hexdigest()
with tempfile.TemporaryDirectory() as tmp:
    db = Path(tmp) / 'test.sqlite'
    data = dict(agent=options.get('host','omp'),session='session-private',workspace='private-workspace',
                request={'prompt':'probe-9 确认结果'},delivery=dict(body=body,sha256=sha(body),
                bytes=len(body.encode()),host_received=True,displayed=False))
    data.update(options.get('data',{}))
    data.get('delivery',{}).update(options.get('receipt',{}))
    status = options.get('status','completed')
    if options.get('conflict'):
        del data['delivery']
        data['handoff']={'conflicts':['private-file']}
    c = sqlite3.connect(db)
    c.execute('create table delegations (delegation_id text, binding_id text, status text, data text)')
    c.execute('insert into delegations values (?,?,?,?)',('id-private','binding-private',status,json.dumps(data)))
    c.commit()
    c.close()
    before = db.read_bytes()
    args = ['--db',str(db),'--socket','case1','--pane','%7','--delegation','id-private',
            '--session','session-private','--host',options.get('host','omp'),'--workspace','private-workspace','--marker','probe-9']
    if options.get('conflict'): args.append('--conflict')
    args += options.get('extra',[])
    def capture(cmd, **kw):
        assert cmd[1:3] == ['-L','case1'] and cmd[3] in ['display-message','capture-pane']
        assert cmd[cmd.index('-t')+1] == '%7' and '-p' in cmd
        if cmd[3]=='display-message':
            values={'pane_id':'%7','pane_pid':'4600','pane_dead':'0','pane_height':'4','pane_width':'140',
                    'session_id':'$2','window_id':'@3','pane_current_path':tmp,'alternate_on':'0',
                    'history_size':'1','history_limit':'2000','session_created':'555'}
            return ('\t'.join(values[s[2:-1]] for s in cmd[-1].split('\t'))+'\n').encode()
        text = options.get('screen',' /gemux probe-9 确认结果\n│ '+body+'   │\n\n❯\n')
        return ((options.get('history','private-stuff')+'\n' if '-S' in cmd else '')+text).encode()
    mod = runpy.run_path(sys.argv[1])
    out = StringIO()
    with patch('subprocess.check_output',capture), redirect_stdout(out):
        rc = mod['main'](args)
    assert before == db.read_bytes()
    print(json.dumps([rc,json.loads(out.getvalue())]))
`
  const result = execFileSync('python3', ['-I', '-B', '-c', script, observer], {
    input: JSON.stringify(patch), encoding: 'utf8',
  })
  expect(result).not.toMatch(/private-|session-private|id-private|已交付|标点|probe-9/)
  const [code, data] = JSON.parse(result)
  return { code, ...data }
}

test('matches the complete host receipt on the original terminal and emits no screen contents', () => {
  expect(observe()).toMatchObject({ code: 0, ok: true, visible: 1, retained: 1, lines: [2, 2], ledgerDisplayed: false })
})

test('accounts for the Hermes system gutter and preserves meaningful inner spaces and Unicode', () => {
  const body = 'done  now。\n检查通过'
  const screen = '· /gemux probe-9\n· done  now。\n  检查通过\n❯\n'
  expect(observe({ host: 'hermes', body, screen })).toMatchObject({ ok: true, lines: [2, 3] })
  for (const changed of ['done now。', 'done  now.', 'done  now。x', 'x done  now。']) {
    expect(observe({ host: 'hermes', body, screen: screen.replace('done  now。', changed) })).toMatchObject({
      ok: false, reason: 'NOT_VISIBLE',
    })
  }
  expect(observe({ host: 'omp', body, screen })).toMatchObject({ ok: false })
})

test('does not upgrade scrollback alone, duplicates or a prompt echo to display evidence', () => {
  const body = '已交付 14/14，保留标点。'
  expect(observe({ history: body })).toMatchObject({ code: 1, ok: false, visible: 1, retained: 2 })
  expect(observe({ history: body, screen: '/gemux probe-9\n' })).toMatchObject({ ok: false, visible: 0, retained: 1 })
  expect(observe({ screen: '/gemux probe-9\n' + body + '\n' + body })).toMatchObject({ ok: false, visible: 2 })
  expect(observe({ data: { request: { prompt: 'probe-9 ' + body } } })).toMatchObject({ code: 2, reason: 'PROMPT_ECHO_AMBIGUOUS' })
  expect(observe({ screen: body + '\nprobe-9' })).toMatchObject({ ok: false, reason: 'PANE_MARKER_MISSING' })
})

test('rejects prior or altered receipts and fails closed on a changed session or workspace', () => {
  for (const receipt of [{ bytes: 1 }, { sha256: '0'.repeat(64) }, { host_received: false }]) {
    expect(observe({ receipt })).toMatchObject({ code: 2, ok: false })
  }
  for (const data of [{ agent: 'hermes' }, { session: 'other' }, { workspace: 'other' },
    { request: { delegation_id: 'other', prompt: 'probe-9' } }]) {
    expect(observe({ data })).toMatchObject({ code: 2, ok: false })
  }
  expect(observe({ extra: ['--cwd', '/'] })).toMatchObject({ code: 2, reason: 'WRONG_PANE_CWD' })
})

test('conflict evidence is distinct from delivery and cannot be inferred from the prompt', () => {
  const refusal = { conflict: true, status: 'waiting', screen: '/gemux probe-9\nGemux HANDOFF_CONFLICT\n' }
  expect(observe(refusal)).toMatchObject({ ok: true, kind: 'conflict', reason: 'CONFLICT_VISIBLE' })
  expect(observe({ ...refusal, status: 'completed' })).toMatchObject({ code: 2, ok: false })
  expect(observe({ ...refusal, screen: 'probe-9\nNOT_HANDOFF_CONFLICT' })).toMatchObject({ ok: false })
  expect(observe({ ...refusal, data: { request: { prompt: 'probe-9\nHANDOFF_CONFLICT' } } })).toMatchObject({ ok: false })
})
