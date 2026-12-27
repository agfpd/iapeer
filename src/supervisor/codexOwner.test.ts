import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { newWebClient } from '../dialog/inputId.ts'
import type { DialogBinding, DialogDispatch, DialogReply } from '../dialog/types.ts'
import { splitOwnerArgs } from './codexOwnerArgs.ts'
import { CodexOwnerSession } from './codexOwnerSession.ts'
import { clientFrame, CodexWire, CodexWireClose, type RpcMessage } from './codexOwnerWire.ts'

const cwd = '/work', dir = '/private/tmp/fixture'
const base = ['/bin/codex', '--no-alt-screen', '-C', cwd]
const flags = ['-c','approval_policy=on-request','-c','sandbox_mode=workspace-write',
  '-c','sandbox_workspace_write.network_access=false','-c','sandbox_workspace_write.writable_roots=["/work/docs"]']
const plan = splitOwnerArgs([...base,...flags], cwd, 'gated', dir)
const policy = { approvalPolicy:'on-request', approvalsReviewer:'user', activePermissionProfile:null,
  sandbox:{ type:'workspaceWrite', writableRoots:['/work/docs'], networkAccess:false,
    excludeTmpdirEnvVar:false, excludeSlashTmp:false } }
const getHeader = Buffer.from('GET / HTTP/1.1\r\nUpgrade: websocket\r\n\r\n')

test('split already composed options; gated is enforced by the server, never the remote TUI', () => {
  const resume = randomUUID()
  const args = [base[0],'resume',resume,...base.slice(1),...flags,'-c','developer_instructions="sample"','--model','gpt']
  const split = splitOwnerArgs(args,cwd,'gated',dir)
  expect(split.server).toEqual([base[0],'app-server','--listen','unix://'+dir+'/s',...flags,
    '-c','developer_instructions="sample"','-c','model="gpt"'])
  expect(split.tui).toEqual([base[0],'resume',resume,'--remote','unix://'+dir+'/t',...base.slice(1)])
  expect(split.policyMatches(policy)).toBe(true)
  for (const sandbox of [{...policy.sandbox,networkAccess:true},{...policy.sandbox,writableRoots:[]}])
    expect(split.policyMatches({...policy,sandbox})).toBe(false)
  const bypass = '--dangerously-bypass-approvals-and-sandbox'
  for (const tail of [[],[bypass],[...flags,bypass],[...flags,'-c','approval_policy=never'],[...flags,'--nope']])
    expect(() => splitOwnerArgs([...base,...tail],cwd,'gated',dir)).toThrow()
  // Pure argv test only: never run an unguarded shell or model.
  const yolo = splitOwnerArgs([...base,bypass],cwd,'yolo',dir)
  expect(yolo.policyMatches({...policy,approvalPolicy:'never',sandbox:{type:'dangerFullAccess'}})).toBe(true)
  expect(yolo.policyMatches(policy)).toBe(false)
  expect(() => splitOwnerArgs([...base,...flags],cwd,'yolo',dir)).toThrow()
})

test('wire preserves original frames in both directions; no implicit TCP, extension or binary fallback', () => {
  const messages: RpcMessage[] = [], output: Buffer[] = []
  const wire = new CodexWire(true, b => output.push(b), m => { messages.push(m); return true })
  const client = [1,200,80000].map(n => ({text:'я'.repeat(n)}))
  const buf = Buffer.concat([getHeader,...client.map(clientFrame)])
  wire.receive(buf.subarray(0, 4))
  expect(wire.ready).toBe(false)
  wire.receive(buf.subarray(4,-10))
  expect(wire.ready).toBe(false)
  wire.receive(buf.subarray(-10))
  expect(wire.ready).toBe(true)
  expect(messages).toEqual(client)
  expect(Buffer.concat(output).equals(buf)).toBe(true)
  expect(() => wire.receive(Buffer.from([0x88,0x80,1,2,3,4]))).toThrow(CodexWireClose)
  expect(() => wire.receive(Buffer.from([0x81,0]))).toThrow()

  const upstream: Buffer[] = []
  const response = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n')
  const server = new CodexWire(false, b => upstream.push(b), m => m.id !== 1)
  server.receive(Buffer.concat([response,Buffer.from('\r\n')]))
  const f = (code:number, text:string) => Buffer.concat([Buffer.from([code,text.length]),Buffer.from(text)])
  const ping = f(137,''), kept = f(129,'{"id":2}')
  server.receive(f(1,'{"id":'))
  expect(server.ready).toBe(false)
  server.receive(Buffer.concat([ping,f(128,'1}'),kept]))
  expect(server.ready).toBe(true)
  expect(upstream.slice(1)).toEqual([ping,kept])
  expect(() => server.receive(f(130,'abc'))).toThrow()
  expect(() => new CodexWire(false,()=>{},()=>true).receive(Buffer.concat([response,
    Buffer.from('Sec-WebSocket-Extensions: permessage-deflate\r\n\r\n')]))).toThrow()
})

function fixture(resume?: string) {
  let current: DialogBinding | undefined
  const generation = randomUUID()
  const session = new CodexOwnerSession({
    get current(){ return current },
    select(s) { return current = {...s,generation,epoch:randomUUID(),from:0,observedTo:0} as DialogBinding },
    clear() { current = undefined },
    refresh() {},
  }, {...plan,resume}, cwd, () => ({ownerPid:10,tuiPid:20}))
  const replies: DialogReply[] = []
  const sent: RpcMessage[] = []
  const wire = new CodexWire(true, () => {}, m => { sent.push(m); return true })
  wire.receive(getHeader)
  const req = (): DialogDispatch => ({threadId:current!.threadId,generation,epoch:current!.epoch,
    text:'да',queue:false,clientUserMessageId:newWebClient()})
  const send = (arg: DialogDispatch = req()) => session.dispatch(arg,b => wire.receive(b),r => replies.push(r))
  const result = (id:string, override = {}) => ({...policy, thread: {id,sessionId:id,cwd,
    path:cwd+'/'+id+'.jsonl',ephemeral:false,parentThreadId:null,forkedFromId:null,
    threadSource:'user',canAcceptDirectInput:true,historyMode:'paginated',source:'vscode',
    originator:'codex-tui',status:{type:'idle'},...override}})
  const select = (thread = randomUUID()) => {
    const id = randomUUID()
    session.fromTui({id,method:'thread/start'})
    session.fromOwner({id,result:result(thread)})
    return thread
  }
  return {session,req,send,replies,sent,result,select,get pin(){ return current }}
}

test('untagged duplicate inputs; correlate typed responses; steer only the proven turn and preserve queue', () => {
  const f = fixture(), s = f.session
  const threadId = f.select(), turnId = randomUUID(), first = f.req()
  f.send(first)
  const input = [{type:'text',text:'да',text_elements:[]}]
  expect(f.sent[0].method).toBe('turn/start')
  expect(f.sent[0].params).toEqual({threadId,input,clientUserMessageId:first.clientUserMessageId})
  f.send()
  expect(f.replies.pop()?.state).toBe('refused')
  expect(s.fromOwner({id:f.sent[0].id,result:{turn:{id:turnId}}})).toBe(false)
  expect(f.replies.pop()).toEqual({state:'accepted',turnId})
  f.send()
  expect(f.sent[1].method).toBe('turn/steer')
  expect(f.sent[1].params).toEqual({threadId,input,clientUserMessageId:f.sent[1].params.clientUserMessageId,
    expectedTurnId:turnId})
  expect(f.sent[1].params.clientUserMessageId).not.toBe(first.clientUserMessageId)
  s.fromOwner({id:f.sent[1].id,result:{turnId:randomUUID()}})
  expect(f.replies.pop()?.state).toBe('uncertain')
  const queue = {...f.req(),queue:true}
  f.send(queue)
  expect(f.sent[2].method).toBe('thread/queue/add')
  const queueId = randomUUID()
  s.fromOwner({id:f.sent[2].id,result:{queuedSubmission:{id:queueId,input,clientUserMessageId:queue.clientUserMessageId}}})
  expect(f.replies.pop()).toEqual({state:'queued',queueId})
  f.send(queue)
  s.fromOwner({id:f.sent[3].id,result:{queuedSubmission:{id:queueId,input,clientUserMessageId:newWebClient()}}})
  expect(f.replies.pop()?.state).toBe('uncertain')
})

test('native approvals and PTY inputs block admission; no refused or duplicated receipt after a write', () => {
  const f = fixture(), s = f.session, threadId = f.select()
  s.fromOwner({id:123,method:'item/commandExecution/requestApproval',params:{threadId}})
  f.send()
  expect(f.replies.pop()?.state).toBe('refused')
  s.fromTui({id:123,result:{decision:'decline'}})
  s.fromTui({id:5,method:'turn/start',params:{threadId}})
  f.send()
  expect(f.replies.pop()?.state).toBe('refused')
  s.fromOwner({id:5,error:{code:1}})
  expect(f.sent).toHaveLength(0)
  f.send()
  s.fromOwner({id:f.sent[0].id,error:{code:1}})
  expect(f.replies.pop()?.state).toBe('uncertain')
  s.dispatch(f.req(), () => { s.close(); throw Error('socket failed') }, r => f.replies.push(r))
  expect(f.replies.map(x => x.state)).toEqual(['uncertain'])
})

test('freshOnly grants exactly the first idle, unwritten parent even across a local race', () => {
  for (const race of ['none', 'turn/start', 'thread/queue/add', 'active', 'new', 'bytes', 'queued']) {
    const f = fixture(), s = f.session, threadId = f.select()
    if (race === 'turn/start' || race === 'thread/queue/add') {
      s.fromTui({id:1,method:race,params:{threadId}})
      s.fromOwner({id:1,result:{}})
    }
    if (race === 'active')
      s.fromOwner({method:'turn/started',params:{threadId,turn:{id:randomUUID()}}})
    if (race === 'new') f.select()
    if (race === 'bytes') f.pin!.observedTo = 10
    f.send({...f.req(),freshOnly:true,queue:race === 'queued'})
    if (race === 'none') {
      expect(f.sent[0].method).toBe('turn/start')
      s.fromOwner({id:f.sent[0].id,error:{code:-1}})
      f.send({...f.req(),freshOnly:true})
    } else expect(f.sent).toHaveLength(0)
    expect(f.replies.pop()?.state).toBe('refused')
  }
})

test('foreign, ephemeral, lineage, wrong path and fallback on exact resume cannot create a grant', () => {
  const f = fixture(), s = f.session
  const parent = f.select(), epoch = f.pin!.epoch, title = randomUUID()
  s.fromTui({id:'helper',method:'thread/start',params:{ephemeral:true,threadSource:'thread_title'}})
  s.fromOwner({id:'helper',result:f.result(title,{ephemeral:true,threadSource:'thread_title'})})
  s.fromTui({id:1,method:'turn/start',params:{threadId:title}})
  s.fromOwner({method:'thread/started',params:f.result(randomUUID())})
  expect(f.pin?.epoch).toBe(epoch)
  for (const change of [{source:'other'},{cwd:'/other'},{path:null},{forkedFromId:parent},{historyMode:'future'}]) {
    s.fromTui({id:3,method:'thread/start'})
    s.fromOwner({id:3,result:f.result(randomUUID(),change)})
    expect(f.pin).toBeUndefined()
  }
  s.fromTui({id:4,method:'thread/start'})
  expect(() => s.fromOwner({id:4,result:{...f.result(parent),approvalPolicy:'never'}})).toThrow()
  const exact = fixture(parent)
  exact.select()
  expect(exact.pin).toBeUndefined()
  exact.session.fromTui({id:5,method:'thread/resume',params:{threadId:parent}})
  exact.session.fromOwner({id:5,result:f.result(parent,{source:'cli'})})
  expect(exact.pin?.threadId).toBe(parent)
})

function attemptedSwitch(method:string) {
  const f = fixture(), s = f.session
  const a = f.select(), prior = f.req()
  s.fromTui({id:2,method,params:{threadId:randomUUID()}})
  expect(f.pin).toBeUndefined()
  s.fromOwner({id:2,error:{code:-1}})
  expect(f.pin).toBeUndefined()
  s.fromOwner({method:'thread/status/changed',params:{threadId:a,status:{type:'idle'}}})
  s.fromTui({id:3,method:'thread/read',params:{threadId:a}})
  s.fromOwner({id:3,result:f.result(a)})
  f.send(prior)
  expect(f.replies.pop()?.state).toBe('refused')
  const confirm = {id:4,method:'turn/start',params:{threadId:a,clientUserMessageId:randomUUID(),turnTrigger:'user'}}
  return {f,s,a,prior,confirm}
}

test('failed new/resume stays sealed until a subsequent accepted local input proves A under a new epoch', () => {
  for (const method of ['thread/start','thread/resume']) {
    const {f,s,a,prior,confirm} = attemptedSwitch(method)
    s.fromTui(confirm)
    expect(f.pin).toBeUndefined()
    s.fromOwner({id:4,result:{turn:{id:randomUUID()}}})
    expect(f.pin?.threadId).toBe(a)
    expect(f.pin?.epoch).not.toBe(prior.epoch)
    f.send(prior)
    expect(f.replies.pop()?.state).toBe('refused')
    f.send()
    expect(f.sent[0].method).toBe('turn/steer')
    s.close()
  }
})

test('neither an override nor a late TUI confirmation of A after B can reopen A', () => {
  const {f,s,a,confirm} = attemptedSwitch('thread/resume')
  s.fromTui(confirm)
  const b = f.select(), newEpoch = f.pin!.epoch
  s.fromOwner({id:4,result:{turn:{id:randomUUID()}}})
  s.fromOwner({method:'thread/closed',params:{threadId:a}})
  expect(f.pin?.threadId).toBe(b)
  expect(f.pin?.epoch).toBe(newEpoch)
  f.send()
  expect(f.sent[0].method).toBe('turn/start')
  s.close()
  const g = attemptedSwitch('thread/start')
  g.s.fromTui({...g.confirm,params:{...g.confirm.params,permissions:{}}})
  g.s.fromOwner({id:4,result:{turn:{id:randomUUID()}}})
  expect(g.f.pin).toBeUndefined()
})

test('late selection and private ACK for A do not change the new B pin or its active turn', () => {
  const f = fixture(), s = f.session, a = f.select()
  f.send()
  s.fromTui({id:7,method:'thread/resume',params:{threadId:a}})
  const b = f.select(), epoch = f.pin!.epoch
  s.fromOwner({id:7,result:f.result(a)})
  expect(s.fromOwner({id:f.sent[0].id,result:{turn:{id:randomUUID()}}})).toBe(false)
  expect(f.pin?.threadId).toBe(b)
  expect(f.pin?.epoch).toBe(epoch)
  f.send()
  expect(f.sent[1].method).toBe('turn/start')
  s.close()
})

test('ordinary subagent spawn and reads keep root; explicitly viewing a child seals the TUI cache', () => {
  const f = fixture(), s = f.session, parent = f.select(), child = randomUUID()
  const active = f.req()
  const result = f.result(child, {threadSource:'subagent', sessionId:parent, parentThreadId:parent})
  s.fromOwner({method:'thread/started',params:{thread:result.thread}})
  s.fromTui({id:1,method:'thread/read',params:{threadId:child}})
  s.fromOwner({id:1,result})
  expect(f.pin?.epoch).toBe(active.epoch)
  s.fromTui({id:2,method:'thread/resume',params:{threadId:child}})
  expect(f.pin).toBeUndefined()
  s.fromOwner({id:2,result})
  s.fromTui({id:3,method:'thread/resume',params:{threadId:parent}})
  s.fromOwner({id:3,result:f.result(parent)})
  expect(f.pin).toBeUndefined()
  f.send(active)
  expect(f.replies.at(-1)?.state).toBe('refused')
  expect(f.sent).toHaveLength(0)
})
