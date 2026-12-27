import { afterEach, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { upsertPeer } from '../registry/index.ts'
import { loadLifecycleConfig, setIdleReaped } from '../lifecycle/index.ts'
import { writePidFile } from '../supervisor/paths.ts'
import { liveHostToken } from './binding.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { writeAcceptance, acceptancePath, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { captureLegacySleepers, legacyContinuation, pinLegacySleep, retainLegacyReceipt } from './migration.ts'

const identity = 'codex-example', personality = 'example'
let dir:string, cwd:string, file:string, hostFile:string, thread:string, data:string, park:string
let env:NodeJS.ProcessEnv, cfg:ReturnType<typeof loadLifecycleConfig>, receipt:AcceptanceRecord

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(),'w29-migration-')))
  cwd = join(dir,'peer')
  const home = join(dir,'home'), root = join(dir,'iap')
  env = {IAPEER_TEST_SANDBOX:'1',HOME:dir,CODEX_HOME:home,IAPEER_ROOT:root,IAPEER_LAUNCHAGENTS_DIR:join(dir,'none')}
  cfg = loadLifecycleConfig(env)
  for (const path of [join(cwd,'.iapeer'),join(home,'sessions'),cfg.stateDir]) mkdirSync(path,{recursive:true})
  await upsertPeer({cwd,personality,runtime:'codex',intelligence:'artificial'},{env})
  thread = randomUUID()
  const turn_id = randomUUID(), id = randomUUID(), token = '9000001 fixture'
  const rendered = '<iap from="actor">пример</iap>', message = rendered+'\n[iapeer deliveryId='+id+']'
  file = join(home,'sessions','rollout-'+thread+'.jsonl')
  hostFile = join(cfg.stateDir,identity+'.last-hosting')
  park = join(cfg.stateDir,identity+'.idle-reaped')
  setIdleReaped(cfg,identity)
  writeFileSync(hostFile,'host:'+token+'\n')
  writeFileSync(join(cfg.stateDir,identity+'.work-origin.json'),JSON.stringify({
    identity,personality,runtime:'codex',sessionToken:'host:'+token,cwd,nativeDeliveryId:id,rendered,ts:1}))
  const row = (type:string,payload:object) => JSON.stringify({type,payload,timestamp:new Date()})+'\n'
  data = row('session_meta',{source:'cli',originator:'codex-tui',history_mode:'paginated',
      thread_source:'user',cwd,id:thread,session_id:thread})
    + row('event_msg',{type:'task_started',thread_id:thread,turn_id})
    + row('response_item',{type:'message',role:'user',content:[{type:'input_text',text:message}]})
    + row('event_msg',{type:'item_completed',thread_id:thread,turn_id,item:{type:'UserMessage',
        id:randomUUID(),client_id:randomUUID(),content:[{type:'text',text:message,text_elements:[]}]}})
    + row('event_msg',{type:'task_complete',thread_id:thread,turn_id})
  writeFileSync(file,data)
  writeFileSync(join(home,'history.jsonl'),JSON.stringify({session_id:thread,text:message})+'\n')
  receipt = {id,identity,token,home,cwd,message,snapshot:{historyOffset:0,offsets:[],
    rollout:file,rolloutId:thread,rolloutKey:fileKey(statSync(file))},
    createdAt:1,updatedAt:2,writerPid:9000002,writerToken:null,status:'delivered'}
  writeAcceptance(cfg.supervisorRunDir!,receipt)
})
afterEach(() => rmSync(dir,{recursive:true,force:true}))
const proof = () => legacyContinuation(cfg,env,identity,cwd)?.ref

test('exact last-host proof is frozen without keeping the original receipt or accepting mutations', () => {
  expect(retainLegacyReceipt(cfg,receipt)).toBe(true)
  expect(proof()).toBe(thread)
  captureLegacySleepers(cfg,env)
  expect(retainLegacyReceipt(cfg,receipt)).toBe(false)
  rmSync(acceptancePath(cfg.supervisorRunDir!,receipt.id))
  expect(proof()).toBe(thread)
  writeFileSync(file,data.replaceAll('пример','привал'))
  expect(proof()).toBeUndefined()
  writeFileSync(file,data)
  expect(proof()).toBe(thread)
  writeFileSync(park,'2001-01-01T00:00:00Z\n')
  expect(proof()).toBeUndefined()
})

test('replacement host needs explicit confirmation of that exact proven root, never just cwd',async () => {
  writeFileSync(hostFile,'host:9000009 next\n')
  captureLegacySleepers(cfg,env)
  expect(proof()).toBeUndefined()
  expect(await pinLegacySleep(env,personality,randomUUID())).toBe(false)
  expect(await pinLegacySleep({...env,PEER_IDENTITY:'web-fixture'},personality,thread)).toBe(false)
  expect(await pinLegacySleep(env,personality,thread)).toBe(true)
  rmSync(acceptancePath(cfg.supervisorRunDir!,receipt.id))
  expect(proof()).toBe(thread)
  writeFileSync(hostFile,'host:9000010 another\n')
  expect(proof()).toBeUndefined()
})

test('hosted local installer: registered cwd, real hosting and exact independent delivery are all required',async () => {
  writeFileSync(hostFile,'host:9000009 next\n')
  const installer = join(dir,'installer'), id = 'codex-installer'
  mkdirSync(join(installer,'.iapeer'),{recursive:true})
  writeFileSync(join(installer,'.iapeer','peer-profile.json'),JSON.stringify({
    personality:'installer',default_runtime:'codex',intelligence:'artificial'}))
  await upsertPeer({personality:'installer',runtime:'codex',intelligence:'artificial',cwd:installer},{env})
  writePidFile(cfg.supervisorRunDir!,id,process.pid)
  const token = liveHostToken(cfg.supervisorRunDir!,id)!
  const invoke = (deliveryId:string, host=token, path=installer) => Bun.spawnSync([process.execPath,'--no-install',
    join(import.meta.dir,'../cli/index.ts'),'dialog','pin',personality,'--thread-id',thread,'--confirm-reload',deliveryId],{
    env:{...env,PATH:process.env.PATH,PEER_RUNTIME:'codex',PEER_PERSONALITY:'installer',
      PEER_IDENTITY:id,IAPEER_HOST_TOKEN:host},cwd:path, timeout:8000})
  expect(invoke(randomUUID()).exitCode).toBe(2)
  expect(invoke(receipt.id,'host:9000010 stale').exitCode).toBe(2)
  expect(invoke(receipt.id,token,dir).exitCode).toBe(2)
  expect(proof()).toBeUndefined()
  expect(invoke(receipt.id).exitCode).toBe(0)
  expect(legacyContinuation(cfg,env,identity,cwd)?.actor).toBe(id)
})
