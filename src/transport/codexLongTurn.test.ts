import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { upsertPeer } from '../registry/index.ts'
import { writeAcceptance } from '../launch/acceptanceStore.ts'
import { fileKey } from '../launch/codexTurn.ts'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { listFailoverTasks, recordFailoverTask } from '../lifecycle/failover.ts'
import { readInflight, recordInflight } from '../lifecycle/inflight.ts'
import { pidPath } from '../supervisor/paths.ts'

const identity = 'codex-fixture'
const count = 83
const MiB = 1024 * 1024

// Real legacy CLI layout: a history-backed submission may get its native
// queue ACK before its turn or offset is available. The 256 KiB fast path
// can no longer see task_started for most steers. Some inflight entries
// already have exact bindings from a sweep while the turn was in progress.
async function fixture(root: string) {
  const home = join(root,'native')
  const env = { HOME:root, CODEX_HOME:home, IAPEER_TEST_SANDBOX:'1', IAPEER_ROOT:join(root,'iap'),
    IAPEER_LAUNCHAGENTS_DIR:join(root,'agents') }
  const cfg = loadLifecycleConfig(env)
  const dir = cfg.supervisorRunDir!
  for (const path of [join(home,'sessions'), cfg.stateDir, dir]) mkdirSync(path,{recursive:true})
  await upsertPeer({personality:'fixture',runtime:'codex',intelligence:'artificial',cwd:root},{env})
  const token = String(process.pid)
  const pidFile = pidPath(dir,identity)
  writeFileSync(pidFile,token)
  const rolloutId = randomUUID(), turnId = randomUUID()
  const rollout = join(home,'sessions','rollout-'+rolloutId+'.jsonl')
  const history = join(home,'history.jsonl')
  const ts = Date.now()
  let offset = 0, historyOffset = 0
  function row(type:string, payload:object) {
    const line = JSON.stringify({type,payload,timestamp:new Date(ts).toISOString()})+'\n'
    appendFileSync(rollout,line)
    offset += Buffer.byteLength(line)
  }
  row('session_meta',{id:rolloutId,session_id:rolloutId,source:'cli',cwd:root})
  const ref = {rollout,rolloutKey:fileKey(statSync(rollout)),rolloutId}
  const start = offset
  const offsets:number[] = []
  const block = 'long-turn-probe:'+'x'.repeat(96*1024)
  for (let i=0;i<count;i++) {
    const baseline = offset
    const id = randomUUID()
    const rendered = '<iap from="sender" runtime="codex">\n<msg>да</msg>\n</iap>'
    const message = rendered+'\n[iapeer deliveryId='+id+']'
    const snapshot = {offsets:[[rollout,baseline] as [string,number]],historyOffset,...(i===0 && ref)}
    const line = JSON.stringify({session_id:rolloutId,text:message})+'\n'
    appendFileSync(history,line)
    historyOffset += Buffer.byteLength(line)
    if (i===0) row('event_msg',{type:'task_started',turn_id:turnId,thread_id:rolloutId})
    const inputOffset = offset
    offsets.push(inputOffset)
    row('response_item',{type:'message',role:'user',content:[{type:'input_text',text:message}]})
    row('event_msg',{type:'item_completed',turn_id:turnId,thread_id:rolloutId,
      item:{type:'UserMessage',id:randomUUID(),client_id:randomUUID(),content:[{type:'text',text:message}]}})
    writeAcceptance(dir,{id,identity,token,cwd:root,home,message,snapshot,status:'delivered',
      writerPid:process.pid,writerToken:null,createdAt:ts,updatedAt:ts,
      codexInput:{...ref,...(i<28 && {inputOffset}),...(i===0 && {turnId})}})
    const note = {identity,personality:'fixture',runtime:'codex',sessionToken:'host:'+token,cwd:root,
      caller:{runtime:'codex',personality:'sender'},message:'да',rendered,sentAt:'01:02:03',
      nativeDeliveryId:id,failoverEligible:true as const,acceptedAtMs:ts}
    recordInflight(cfg.stateDir,{...note,id:randomUUID(),ts,...(i<44 && {codexInput:{...ref,turnId,inputOffset}})})
    recordFailoverTask(cfg,note)
    for (let j=0;j<3;j++) row('response_item',{type:'reasoning',summary:[{type:'summary_text',text:block}]})
  }
  const completed = Math.floor(ts/1000)+1
  row('event_msg',{type:'task_complete',turn_id:turnId,thread_id:rolloutId,last_agent_message:'ok',completed_at:completed})
  expect(offset-start).toBeGreaterThan(22*MiB)
  const end = offset
  const later = randomUUID()
  row('event_msg',{type:'task_started',turn_id:later})
  for (let j=0;j<182;j++) row('response_item',{type:'reasoning',summary:[{type:'summary_text',text:block}]})
  row('event_msg',{type:'task_complete',turn_id:later,last_agent_message:'not the evidence',completed_at:completed+100})
  appendFileSync(history,JSON.stringify({session_id:randomUUID(),text:'z'.repeat(750*1024)})+'\n')
  expect(offset-end).toBeGreaterThan(16*MiB)
  expect(readInflight(cfg.stateDir,identity).filter(e=>!e.codexInput)).toHaveLength(39)
  expect(listFailoverTasks(cfg).filter(t=>t.state==='watching')).toHaveLength(count)
  return {cfg,env,pidFile,offsets,turnId,rolloutId,bytes:offset,terminalAtMs:completed*1000}
}

// Run the instrumented probe in a separate Bun process. No replacements
// in the test runner or other suites, and the second pass has a cold cache.
const probe = String.raw`
  import { nativeCodexProof } from './codexProof.ts'
  import { processInflight } from '../daemon/main.ts'
  import { processFailovers } from '../daemon/failover.ts'
  import { loadLifecycleConfig } from '../lifecycle/index.ts'
  import { readInflight } from '../lifecycle/inflight.ts'
  const env=process.env
  if(env.IAPEER_TEST_SANDBOX!=='1' || env.IAPEER_ROOT!==env.HOME+'/iap') throw Error('not a fixture')
  const cfg=loadLifecycleConfig(env), identity='codex-fixture'
  const parse=JSON.parse
  let bytes=0, starts=0, calls=0
  JSON.parse=(s,...args)=>{
    const r=parse(s,...args)
    if(r?.type==='event_msg' && r.payload?.type==='task_started') starts++
    if(s.length>=96000 && s.includes('long-turn-probe:')) bytes+=s.length
    return r
  }
  const send=async()=>{calls++;throw Error('unexpected send')}
  const entries=readInflight(cfg.stateDir,identity)
  const proofs=env.PHASE==='live' ? entries.map(e=>{
    const p=nativeCodexProof(e,env)
    return p?.terminal && p.success && p.processed && p.terminalAtMs===Number(env.END_MS) &&
      p.turnId===env.TURN && p.rolloutId===env.SESSION ? p.input.inputOffset : null
  }) : []
  await processFailovers(cfg,env,{env},undefined,{send})
  await processInflight(cfg,env,{env},{send})
  console.log(JSON.stringify({calls,bytes,starts,proofs,left:readInflight(cfg.stateDir,identity).length}))
`

test('83 legacy steers: one long completed Codex turn clears both ledgers, never interrupts or replays after restart', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'iap-long-')))
  try {
    const f = await fixture(root)
    function run(phase:'live'|'restart') {
      const result = Bun.spawnSync([process.execPath,'--no-install','-e',probe],{cwd:import.meta.dir,
        env:{...f.env,PHASE:phase,TURN:f.turnId,SESSION:f.rolloutId,END_MS:String(f.terminalAtMs)},stdout:'pipe',stderr:'pipe'})
      if (result.exitCode!==0) throw Error(result.stderr.toString())
      return JSON.parse(result.stdout.toString())
    }
    const live = run('live')
    const finished = listFailoverTasks(f.cfg,true).filter(t=>t.state==='finished').length
    rmSync(f.pidFile)
    const restart = run('restart')
    expect({proven:live.proofs.filter(Number.isInteger).length,finished,held:live.left,
      liveSends:live.calls,restartSends:restart.calls,remaining:restart.left})
      .toEqual({proven:count,finished:count,held:0,liveSends:0,restartSends:0,remaining:0})
    expect(live.proofs).toEqual(f.offsets)
    // One decode per consumer would still be OK. One per input is not.
    expect(live.starts).toBeGreaterThan(0)
    expect(live.starts).toBeLessThanOrEqual(12)
    expect(live.bytes).toBeLessThanOrEqual(f.bytes*6)
    expect(listFailoverTasks(f.cfg)).toHaveLength(0)
  } finally { rmSync(root,{recursive:true,force:true}) }
},30000)
