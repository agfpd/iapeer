// Run only with sandbox helpers that use a mock Bot API and no external side effects.
import assert from 'node:assert/strict'
import { join,resolve } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { sendMessage } from '../src/cli/index.ts'
import { upsertPeer } from '../src/registry/index.ts'
import { startConfiguredDaemon } from '../src/daemon/main.ts'
import { privateDB } from '../src/daemon/failureJournal.ts'
import { fileSHA256, installProofCleanup, stopProofProcess } from './proof-installed-lib.ts'

const [reader,tg,web,watchdog]=process.argv.slice(2).map(p=>resolve(p))
assert(reader && tg && web && process.env.IAPEER_TEST_SANDBOX==='1','IAPEER_TEST_SANDBOX=1 bun scripts/proof-notifier-faces.ts reader.py telegram.ts web.ts')
const root=mkdtempSync('/private/tmp/doc-audit-'), out=mkdtempSync('/private/tmp/nu-faces-')
console.log('evidence',out)
const logs=join(root,'logs/iapeer')
mkdirSync(logs,{recursive:true})
const env={HOME:root,PATH:process.env.PATH!,IAPEER_TEST_SANDBOX:'1',IAPEER_ROOT:root,IAPEER_SOCK_DIR:join(root,'s'),
  IAPEER_LAUNCHAGENTS_DIR:join(root,'agents'),CODEX_HOME:join(root,'codex'),IAPEER_CODEX_BIN:'/usr/bin/false'}
const opts={env,discovery:false,voiceSweepIntervalMs:0,socketPath:join(root,'router.sock')}
let daemon:Awaited<ReturnType<typeof startConfiguredDaemon>>|undefined
const children:ReturnType<typeof Bun.spawn>[]=[]
const cleanup=installProofCleanup(async()=>{
  await Promise.all(children.map(stopProofProcess))
  await daemon?.close()
  rmSync(root,{recursive:true,force:true})
})
function scan(mode='read') {
  const cmd=Bun.spawnSync(['python3',reader!,'--root',root,'--logdir',logs,...(mode==='bootstrap'?['--epoch-bootstrap']:[])],
    {env:{...env,...(mode==='crash'?{DOC_AUDIT_TEST_CRASH_AFTER_SNAPSHOT:'1'}:{})}})
  assert.equal(cmd.exitCode,mode==='crash'?99:0,cmd.stderr.toString())
}
const check=join(root,'scripts/iapeer-monitor/check.log')
function monitor(restored=false) {
  if (!watchdog) return
  mkdirSync(join(root,'scripts/iapeer-monitor'),{recursive:true})
  if(restored) writeFileSync(check,'updated')
  const cmd=Bun.spawnSync(['python3',watchdog,'--root',root,'--once'],{env})
  assert.equal(cmd.exitCode,0,cmd.stderr.toString())
  assert.equal(cmd.stdout.length,0)
}
const sides=['telegram-runtime','web-runtime']
async function wait(suffix:string) {
  const until=Date.now()+45000
  while(!sides.every(k=>existsSync(join(out,k+'.'+suffix)))) {
    if (Date.now()>until || children.some(c=>c.exitCode!==null && c.exitCode!==0)) throw Error('failed waiting for '+suffix)
    await Bun.sleep(100)
  }
}
try {
  await upsertPeer({personality:'sender',cwd:root,runtime:'codex',runtimes:['codex'],intelligence:'artificial',description:''},{env})
  // A pre-epoch event must not be imported by the new reader.
  await assert.rejects(sendMessage({from:'codex-sender',target:'before',message:'PRE_EPOCH',env}))
  scan('bootstrap')
  scan()
  daemon=await startConfiguredDaemon({...opts,port:0})
  const base=new URL(daemon.url!).origin
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/)
  const get=async()=>{
    const r=await fetch(base+'/fleet/v1/notices')
    assert.equal(r.status,200)
    return (await r.json() as any).notices as any[]
  }
  assert.deepEqual(await get(),[])
  for(const script of [tg,web]) children.push(Bun.spawn([process.execPath,script,base,out,...(watchdog?['--monitor']:[])],{env,stdout:'inherit',stderr:'inherit'}))
  await wait('ready')
  const fail=()=>assert.rejects(sendMessage({from:'codex-sender',target:'unregistered',message:'NEVER_SHOW',topic:'notifier-lost',env}))
  await fail()
  scan('crash');scan();scan()
  await wait('1')
  const first=await get()
  assert.equal(first.length,1)
  assert.equal(first[0].counts.unknown,1)
  const log=join(logs,'delivery.log')
  const lock=privateDB(join(logs,'delivery-failures.sqlite'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
    await fail() // locked database: Doc recovers from delivery.log
    renameSync(log,log+'.1')
    mkdirSync(log)
    try { await fail() } finally { rmSync(log,{recursive:true});renameSync(log+'.1',log) }
  } finally {lock.exec('ROLLBACK');lock.close()}
  monitor()
  scan();scan()
  await wait('2');await wait('gap')
  if(watchdog) await wait('silent')
  const second=await get()
  const main=second.find(n=>n.id===first[0].id)
  assert.equal(second.length,watchdog?3:2)
  assert.equal(main.revision,2)
  assert.equal(main.counts.unknown,2)
  assert.equal(main.recovered,false)
  assert(second.some(n=>n.kind==='delivery-audit-gap' && n.recovered===undefined))
  assert(!JSON.stringify(second).includes('NEVER_SHOW'))
  await daemon.close()
  monitor()
  daemon=await startConfiguredDaemon({...opts,port:Number(new URL(base).port)})
  const restarted=await get()
  assert.deepEqual(restarted,second)
  writeFileSync(join(out,'restarted'),'')
  await Bun.sleep(6000)
  if(watchdog){
    monitor(true)
    await wait('restored')
    const known=second.find(n=>n.kind==='monitor-silent')
    const restored=(await get()).find(n=>n.id===known.id)
    assert.equal(restored.revision,2)
    assert.equal(restored.recovered,true)
    await Bun.sleep(3000)
  }
  writeFileSync(join(out,'done'),'')
  await wait('result')
  for(const c of children) assert.equal(await c.exited,0)
  const proof={first,second,restarted,helpers:[reader,tg,web,watchdog].filter(Boolean).map(p=>[p,fileSHA256(p!)]),results:sides.map(k=>JSON.parse(readFileSync(join(out,k+'.result'),'utf8')))}
  writeFileSync(join(out,'evidence.json'),JSON.stringify(proof,null,2))
  console.log('PASS',main.id,main.revision,out)
} finally {await cleanup.run()}
