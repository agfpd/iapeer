import { diagnosticRefusal } from '../daemon/limitresume.ts'
import { expect,test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,utimesSync,readFileSync } from 'node:fs'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { expireAccountLimits, incidentDir, recordAccountLimit } from '../lifecycle/accountlimit.ts'
import { upsertPeer } from '../registry/index.ts'
import { notifierCustody,monitorAllowed } from './notifierCustody.ts'
import type { Control } from './notifierOrigin.ts'
import { deliverToHost } from '../supervisor/deliver.ts'
import { sockPath } from '../supervisor/paths.ts'
import { writeAcceptance } from '../launch/acceptanceStore.ts'
import { processAcceptance } from '../daemon/acceptance.ts'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'

async function stand(run:(r:Awaited<ReturnType<typeof setup>>)=>Promise<void>) {
  const root=mkdtempSync('/tmp/nu-race-')
  try {await run(await setup(root))} finally {rmSync(root,{recursive:true,force:true})}
}
async function setup(root:string) {
  const home=join(root,'codex'),env={HOME:root,CODEX_HOME:home,IAPEER_ROOT:join(root,'iap'),IAPEER_TEST_SANDBOX:'1'}
  const cfg=loadLifecycleConfig(env), at=Date.now()
  let t=at
  const now=()=>t
  const file=join(home,'sessions','rollout-native.jsonl')
  mkdirSync(join(home,'sessions'),{recursive:true})
  mkdirSync(incidentDir(cfg),{recursive:true})
  writeFileSync(join(home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:'workspace',id_token:'h.eyJzdWIiOiJ1In0.s'}}))
  utimesSync(join(home,'auth.json'),(at-4000)/1000,(at-4000)/1000)
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:'native',cwd:root,timestamp:new Date(at-2000).toISOString()}})+'\n')
  await upsertPeer({personality:'target',runtime:'codex',runtimes:['codex'],cwd:root,intelligence:'artificial',description:''},{env})
  const park=()=>recordAccountLimit(cfg,{runtime:'codex',personality:'target',cwd:root,atMs:at,sessionId:'native',file,
    content:'quota',errorType:'usage_limit_exceeded',resetsAtMs:at+5000},env,now())
  const meta:Control={version:2,origin:'notifier.trigger_forward',deliveryId:randomUUID(),correlationId:randomUUID(),untilMs:at+20000}
  return {cfg,env,from:'notifier-watcher',target:'target',meta,now,park,file,root,home,at,reset:()=>{t=at+6000;expireAccountLimits(cfg,env,t)}}
}

test('live Unix race: claim → account park → last pre-paste gate; reset/restart and unreadable index never replay monitor',()=>stand(async r=>{
  r.meta.origin='notifier.monitor'
  r.meta.createdMs=r.at
  const dir=r.cfg.supervisorRunDir!
  mkdirSync(dir,{recursive:true})
  let bytes=0,dispatches=0
  const listener=Bun.listen({unix:sockPath(dir,'codex-target'),socket:{data(_s,b){bytes+=b.length}}})
  try {
    const call=(op:Parameters<typeof notifierCustody>[1])=>notifierCustody(r,op,async(_,valid)=>{
      dispatches++
      expect(valid()).toBe(true)
      expect(r.park()).toBe(true)
      const result=await deliverToHost(dir,'codex-target','NEVER',{valid})
      expect(result.inputStarted).toBe(false)
      if(!result.ok) throw Error('gate')
    })
    expect((await call('notifier-prepare')).status).toBe('prepared')
    expect((await call('notifier-submit')).status).toBe('unknown')
    r.reset()
    expect(monitorAllowed(r)).toBe(false)
    expect((await call('notifier-lookup')).status).toBe('unknown')
    await call('notifier-submit')
    expect(dispatches).toBe(1)
    expect(bytes).toBe(0)
    rmSync(incidentDir(r.cfg),{recursive:true})
    expect(monitorAllowed(r)).toBe(false)
  } finally {listener.stop(true)}
}))

test('lookup only fences durable prepared; stale submit cannot race a later attempt or missing history',()=>stand(async r=>{
  let sends=0
  const call=(op:Parameters<typeof notifierCustody>[1])=>notifierCustody(r,op,async()=>{sends++})
  expect((await call('notifier-lookup')).status).toBe('unknown')
  expect((await call('notifier-prepare')).status).toBe('prepared')
  expect((await call('notifier-lookup')).status).toBe('rejected')
  expect((await call('notifier-submit')).status).toBe('rejected')
  rmSync(join(r.cfg.stateDir,'notifier-custody.sqlite'))
  expect((await call('notifier-submit')).status).toBe('unknown')
  expect(sends).toBe(0)
}))

test('Linus cadence: unresolved → native user after tick → delivered before manual action, no relay or replay',()=>stand(async r=>{
  let submits=0,notifications=0
  const runDir=r.cfg.supervisorRunDir!, id=r.meta.deliveryId, message='original\n[iapeer deliveryId='+id+']'
  const call=(op:Parameters<typeof notifierCustody>[1])=>notifierCustody(r,op,async()=>{
    submits++
    writeAcceptance(runDir,{id,identity:'codex-target',token:'1',home:r.home,cwd:r.root,message,deliveryOrigin:r.meta,
      snapshot:codexReceiptBaseline(r.home,r.root,message,undefined,r.file).snapshot,status:'unresolved',managed:true,
      createdAt:r.at-130000,updatedAt:r.at,writerPid:2,writerToken:null})
    throw Error('lost ACK')
  })
  await call('notifier-prepare')
  expect((await call('notifier-submit')).status).toBe('unknown')
  const tick=(now:number)=>processAcceptance({runDir,env:r.env,logDir:r.cfg.eventLogDir,routeDeps:{},now,
    send:async()=>{notifications++;throw Error('forbidden')}})
  await tick(r.at)
  expect((await call('notifier-lookup')).status).toBe('unknown')
  writeFileSync(r.file,JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:message}]}})+'\n',{flag:'a'})
  await tick(r.at+60000)
  expect((await call('notifier-lookup')).status).toBe('accepted')
  expect((await call('notifier-submit')).status).toBe('accepted')
  expect([submits,notifications]).toEqual([1,0])
  expect(readFileSync(join(r.cfg.eventLogDir,'delivery.log'),'utf8')).toContain('deliveryId='+id)
}))

test('a started diagnostic has no post-reset model nudge; a quoted deliveryId is not diagnostic proof',()=>stand(async r=>{
  const id=r.meta.deliveryId, message='diagnostic\n[iapeer deliveryId='+id+']'
  const park={identity:'codex-target',runtime:'codex',personality:'target',eventAtMs:r.at,resetsAtMs:r.at+5000,file:r.file}
  writeAcceptance(r.cfg.supervisorRunDir!,{id,identity:park.identity,token:'1',home:r.home,cwd:r.root,message,
    deliveryOrigin:{...r.meta,origin:'notifier.monitor'},snapshot:codexReceiptBaseline(r.home,r.root,message,undefined,r.file).snapshot,
    status:'delivered',createdAt:r.at-1000,updatedAt:r.at,writerPid:2,writerToken:null})
  const append=(text:string)=>writeFileSync(r.file,JSON.stringify({type:'response_item',timestamp:new Date(r.at).toISOString(),
    payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n',{flag:'a'})
  append(message)
  expect(diagnosticRefusal(r.cfg,park)).toBe(true)
  append('actual work quoting '+message)
  expect(diagnosticRefusal(r.cfg,park)).toBe(false)
}))
