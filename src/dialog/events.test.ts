import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { activeBinding, BindingWriter, bindingsPath, readIndex } from './binding.ts'
import { dialogEvents } from './events.ts'
import { dialogInput, takeDialogTicket } from './input.ts'
import { writePidFile } from '../supervisor/paths.ts'
import { loadLifecycleConfig, purgeIdentityState } from '../lifecycle/index.ts'
import type { DialogDispatch } from './types.ts'

let root: string, home: string, runDir: string, file: string, thread: string, turn: string
let writer: BindingWriter, env: NodeJS.ProcessEnv
const peer = 'test', identity = 'codex-test', actor = 'web-sample'
const at = Date.UTC(2026,10,11)
const encode = (r:unknown) => JSON.stringify(r)+'\n'
const page = (cursor?:string, sender = actor) => dialogEvents(runDir,peer,cursor,root,sender)
const event = (item:unknown, thread_id = thread) => encode({type:'event_msg',timestamp:new Date(at).toISOString(),
  payload:{type:'item_completed',thread_id,turn_id:turn,item}})
const speech = (id:string,text='ответ',phase='commentary') => event({type:'AgentMessage',id,phase,content:[{type:'Text',text}]})
const user = (d:DialogDispatch,id:string) => event({type:'UserMessage',id,client_id:d.clientUserMessageId,
  content:[{type:'text',text:d.text,text_elements:[]}]})
function pick() {
  thread = randomUUID()
  turn = randomUUID()
  file = join(home,'sessions','rollout-'+thread+'.jsonl')
  writer.select({threadId:thread,path:file,ownerPid:process.pid,tuiPid:process.pid})
  writeFileSync(file,encode({type:'session_meta',payload:{id:thread,session_id:thread,source:'vscode',
    thread_source:'user',originator:'codex-tui',cwd:root}}))
  writer.refresh()
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(),'w29-public-'))
  home = join(root,'codex')
  env = {HOME:root,CODEX_HOME:home,IAPEER_TEST_SANDBOX:'1',IAPEER_ROOT:root}
  runDir = loadLifecycleConfig(env).supervisorRunDir!
  for (const dir of [join(home,'sessions'),runDir]) mkdirSync(dir,{recursive:true})
  writePidFile(runDir,identity,process.pid)
  writer = new BindingWriter(runDir,identity,root,home)
  pick()
})
afterEach(() => { rmSync(root,{recursive:true,force:true}) })

test('only completed speech of the pinned parent, not reasoning, foreign threads or torn tails', () => {
  const line = speech('m','из 🚚')
  appendFileSync(file,event({type:'Reasoning',id:'hidden',content:[{type:'Text',text:'no'}]})+
    speech('x','child').replace(thread,randomUUID()) + speech('bad','internal','tool') +
    speech('a')+speech('b')+line.slice(0,-1))
  writer.refresh()
  const p = page()
  expect(p.events.map(e=>e.itemId)).toEqual(['a','b'])
  expect(page(p.cursor).cursor).toBe(p.cursor)
  expect(() => page(writer.current!.epoch+':1')).toThrow()
  appendFileSync(file,'\n')
  expect(page(p.cursor).events).toEqual([]) // unobserved suffix, including after host death
  writer.refresh()
  expect(page(p.cursor).events[0].text).toBe('из 🚚')
  expect(() => page('bogus')).toThrow()
})

test('page while actor claim is still sending cannot turn bad RPC evidence into delivered',async () => {
  const q = {env,runDir,actor,peer,requestId:randomUUID(),input:{message:'да',attachments:[],queue:false},
    prepare:async()=>writer.current!,dispatch:async(d:DialogDispatch) => {
      expect(takeDialogTicket(runDir,identity,{...d,text:'different'},()=>true)).toBe(false)
      expect(takeDialogTicket(runDir,identity,d,()=>false)).toBe(false)
      expect(takeDialogTicket(runDir,identity,d,()=>true)).toBe(true)
      expect(takeDialogTicket(runDir,identity,d,()=>true)).toBe(false)
      appendFileSync(file,user(d,randomUUID())+speech('after'))
      writer.refresh()
      expect(page().events.map(e=>e.kind)).toEqual(['speech'])
      return {state:'accepted' as const,turnId:randomUUID()}
    }}
  const r = await dialogInput(q)
  expect(r.state).toBe('review')
  expect(page().events.map(e=>e.kind)).toEqual(['speech'])
})

test('exact native actor, at, turn, item before string parsers; equal local and Web prompts stay distinct',async () => {
  const requestId = randomUUID(), item = randomUUID()
  const marker = '<iap from="operator">да</iap>\n[iapeer assessment v1 id='+randomUUID()+']'
  const q = {env,runDir,actor,peer,requestId,input:{message:marker,attachments:[],queue:false},
    prepare:async()=>writer.current!,dispatch:async(d:DialogDispatch) => {
      expect(takeDialogTicket(runDir,identity,d,()=>true)).toBe(true)
      appendFileSync(file,user({...d,clientUserMessageId:randomUUID()},randomUUID())+
        user(d,item)+speech('note')+speech('answer','ответ','final_answer'))
      writer.refresh()
      return {state:'accepted' as const,turnId:turn}
    }}
  const r = await dialogInput(q)
  expect(r).toMatchObject({state:'delivered',itemId:item,at})
  expect(page().events.map(e=>e.kind)).toEqual(['input','speech','speech'])
  expect(page().events[0]).toMatchObject({requestId,threadId:thread,turnId:turn,itemId:item,at,text:marker})
  expect(page(undefined,'web-another').events.map(e=>e.kind)).toEqual(['speech','speech'])
  expect((await dialogInput({...q,input:undefined})).at).toBe(at)
  writer.clear()
  purgeIdentityState(loadLifecycleConfig(env),identity)
  expect(page().events).toEqual([])
  expect((await dialogInput(q)).itemId).toBe(item) // tombstone not removed
})

test('malformed and oversized records explicitly gap without starving later pages; no content dedup', () => {
  appendFileSync(file,'{"type":"item_completed"\n'+speech('large','a'.repeat(7*1024**2))+
    Array.from({length:421},(_,i)=>speech('m'+i)).join(''))
  writer.refresh()
  const first = page()
  expect(first.gaps?.map(g=>g.reason)).toEqual(['invalid-record','oversize-record'])
  expect(first.more).toBe(true)
  const next = page(first.cursor)
  expect(next.more).toBe(false)
  expect(new Set([...first.events,...next.events].map(e=>e.itemId)).size).toBe(421)
})

test('archived A reports gap; B continues; never switch an active grant to a replacement file', () => {
  const a = file
  appendFileSync(file,speech('old'))
  writer.clear()
  pick()
  appendFileSync(file,speech('new'))
  writer.refresh()
  renameSync(a,a+'.old')
  const result = page()
  expect(result.gaps?.[0].reason).toBe('lost-rollout-proof')
  expect(result.events.map(e=>e.itemId)).toEqual(['new'])
  renameSync(file,file+'.old')
  writeFileSync(file,readFileSync(file+'.old'))
  expect(activeBinding(runDir,identity)).toBeUndefined()
  expect(() => page()).toThrow('lost rollout proof')
})

test('recovery cuts the old interval at its last witnessed byte, not at the later file size', () => {
  appendFileSync(file,speech('old'))
  writer.refresh()
  const old = writer.current!
  appendFileSync(file,speech('late'))
  writer = new BindingWriter(runDir,identity,root,home)
  pick()
  appendFileSync(file,speech('new'))
  writer.refresh()
  expect(readIndex(runDir,identity).intervals[0].to).toBe(old.observedTo)
  expect(page().events.map(e=>e.itemId)).toEqual(['old','new'])
  writeFileSync(bindingsPath(runDir,identity),'{}')
  expect(() => page()).toThrow()
})
