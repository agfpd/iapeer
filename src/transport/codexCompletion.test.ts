import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryCompleted } from './index.ts'
import { busyTurn, waitTurnFinished } from '../cli/index.ts'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { recordInflight } from '../lifecycle/inflight.ts'

const sec = 1800000000
const instant = sec * 1000 + 146
const body = 'synthetic input A'
const row = (type: string, payload: object, ms = 20) =>
  ({ type, timestamp: new Date(sec * 1000 + ms).toISOString(), payload })
const event = (type: string, data = {}, ms = 20) => row('event_msg', { type, turn_id: 'A', ...data }, ms)
const input = (text: string) => row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
const start = [event('task_started'), input(body),
  event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text: body }] } })]
const item = event('item_completed', { item: { type: 'AgentMessage', id: 'msg', phase: 'final_answer', content: [{ type: 'Text', text: '' }] } })
const answer = (id = 'msg', status = 'completed') => row('response_item', {
  type: 'message', role: 'assistant', phase: 'final_answer', status, id, content: [{ type: 'output_text', text: '' }],
})
const done = (data = {}) => event('task_complete', { last_agent_message: null, completed_at: sec, ...data }, 146)
const clean = [...start, item, answer(), done()]
const next = [event('task_started', { turn_id: 'B' }), input('synthetic input B'),
  done({ turn_id: 'B', last_agent_message: 'different answer' })]
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function probe(rows: unknown[], beforeMs?: number, rendered = body) {
  const cwd = mkdtempSync('/tmp/codex-end-')
  roots.push(cwd)
  const file = join(cwd, 'native.jsonl')
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n')+'\n')
  return [false,true].map(strict => deliveryCompleted({ runtime:'codex', personality:'fixture', cwd,
    ts:0, rendered, file }, { HOME:cwd }, beforeMs, strict))
}

test('paired empty native final succeeds; numeric completed_at does not backdate the millisecond boundary', () => {
  expect(probe(clean)).toEqual([true,true])
  expect(probe(clean, instant-1)).toEqual([false,false])
  expect(probe(clean, instant)).toEqual([false,false])
  expect(probe(clean, instant+1)).toEqual([true,true])
  expect(probe([...start,done({ last_agent_message:'x' })], instant+1)).toEqual([true,true])
})

test('stop guard releases all inputs steered into one Codex turn, including across tool calls', async () => {
  const cwd = mkdtempSync('/tmp/stop-multi-')
  roots.push(cwd)
  const env = { HOME:cwd, IAPEER_ROOT:cwd, CODEX_HOME:join(cwd,'codex'), IAPEER_TEST_SANDBOX:'1' }
  const cfg = loadLifecycleConfig(env)
  const sessions = join(env.CODEX_HOME,'sessions')
  for (const dir of [sessions,cfg.stateDir,cfg.supervisorRunDir!]) mkdirSync(dir,{ recursive:true })
  const identity = 'codex-fixture'
  writeFileSync(join(cfg.supervisorRunDir!,identity+'.pid'),String(process.pid))
  const file = join(sessions,'fixture.jsonl')
  const rows = [row('session_meta',{ cwd }),event('task_started')]
  const submit = () => writeFileSync(file, rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
  const ts = Date.now() - 100 // equal timestamps: finishedUpTo cannot conceal a miss
  for (const rendered of ['task one','task two','task three']) {
    recordInflight(cfg.stateDir,{ identity, id:rendered, ts, cwd, runtime:'codex', personality:'fixture',
      sessionToken:'host:'+process.pid, caller:{ personality:'sender',runtime:'claude' },
      message:rendered, rendered, sentAt:new Date(ts).toISOString() })
    rows.push(input(rendered),event('item_completed',{item:{ type:'UserMessage', content:[{ type:'text',text:rendered }] }}),
      row('response_item',{type:'function_call',call_id:rendered}), row('response_item',{type:'function_call_output',call_id:rendered}))
  }
  rows.push(item,answer())
  submit()
  expect(busyTurn(identity,env)).toHaveLength(3)
  expect(await waitTurnFinished(identity,0,env)).toBe(false)
  rows.push(done())
  submit()
  expect(busyTurn(identity,env)).toHaveLength(0)
  expect(await waitTurnFinished(identity,0,env)).toBe(true)
})

test('no terminal borrowing or quoted-input matches; same-turn steering is not a new turn', () => {
  expect(probe([...start,...next])).toEqual([false,false])
  expect(probe([...start,done({ turn_id:'B', last_agent_message:'x' })])).toEqual([false,false])
  expect(probe([...start,done(),...next])).toEqual([true,false])
  expect(probe([...start,done(),...next],undefined,'synthetic input B')).toEqual([true,true])
  expect(probe([...start,input('steer'),item,answer(),done()])).toEqual([true,true])
  expect(probe([row('response_item',{ type:'function_call_output', output:body }),...next])).toEqual([false,false])
  expect(probe([...clean,...clean])).toEqual([false,false])
})

test('abort, error, provider refusal, incomplete pair or outstanding call never establish success', () => {
  const refusal = (total: number) => event('token_count',{ rate_limits:{primary:null,secondary:null},
    info:{total_token_usage:{total_tokens:total}} })
  for (const suffix of [
    [item,answer(),event('turn_aborted')], [item,answer(),done({ error:{codex_error_info:'unauthorized'} })],
    [event('error'),item,answer(),done()], [item,answer(),event('token_count',{ rate_limits:{},info:null }),done()],
    [refusal(100),item,answer(),refusal(100),done()],
    [event('token_count',{rate_limits:{rate_limit_reached_type:'usage'}}),done({ last_agent_message:'x' })],
    [item,answer('other'),done()], [item,answer('msg','incomplete'),done()], [answer(),done()], [item,done()],
    [row('response_item',{type:'custom_tool_call',call_id:'open'}),item,answer(),done()],
  ]) expect(probe([...start,...suffix,...next])).toEqual([true,false])
})
