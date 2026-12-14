// Exercise the real read cut while the secondary sink is the ONLY writable
// sink. All failures and peers are synthetic; no production root or model.
import assert from 'node:assert/strict'
import { join,resolve } from 'node:path'
import { appendFileSync,renameSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,existsSync } from 'node:fs'
import { appendDeliveryEvent } from '../src/daemon/deliverylog.ts'
import { privateDB,recordFailure } from '../src/daemon/failureJournal.ts'
import { fileSHA256 } from './proof-installed-lib.ts'
assert(process.env.IAPEER_TEST_SANDBOX==='1' && process.argv[2])
const reader=resolve(process.argv[2]), hash=fileSHA256(reader)
const root=mkdtempSync('/private/tmp/doc-audit-'), dir=join(root,'logs/iapeer')
const marker=join(dir,'delivery-audit.epoch'),env={HOME:root,IAPEER_ROOT:root,PATH:process.env.PATH!,IAPEER_TEST_SANDBOX:'1'}
const args=['python3',reader,'--root',root,'--logdir',dir]
const scan=()=>{
  const r=Bun.spawnSync(args,{env})
  assert.equal(r.exitCode,0,r.stderr.toString())
}
const fail={ev:'delivery',ok:'false',caller:'codex-fixture',to:'missing'}
const send=()=>appendDeliveryEvent(dir,fail,{env})
try {
  mkdirSync(dir,{recursive:true})
  send()
  const db=privateDB(join(dir,'delivery-failures.sqlite'))
  try {
    db.exec('BEGIN IMMEDIATE')
    send()
    const log=join(dir,'delivery.log')
    appendFileSync(log,'ts=partial ev=delivery caller=fixture')
    const boot=Bun.spawn([...args,'--epoch-bootstrap'],{env,stderr:'inherit'})
    const deadline=Date.now()+5000
    // Keep an incomplete record visible through the exact cut.
    while(!existsSync(marker) && Date.now()<deadline && boot.exitCode===null){send();appendFileSync(log,'ts=partial ev=delivery caller=fixture');await Bun.sleep(2)}
    send()
    assert.equal(await boot.exited,0)
    renameSync(log,log+'.1')
    for(let i=0;i<5;i++)send()
  } finally {db.exec('ROLLBACK');db.close()}
  // Equivalent to process death after journal COMMIT before log append.
  const only=recordFailure(dir,fail,Date.now())!
  assert.equal(only.journal,'ok')
  send()
  const epoch=readFileSync(marker,'utf8').trim()
  const rows=['delivery.log.1','delivery.log'].flatMap(n=>readFileSync(join(dir,n),'utf8').trim().split('\n')).filter(x=>x.includes('eventId='))
  const post=rows.filter(x=>x.includes('auditEpoch='+epoch))
  assert(post.length<rows.length && post.some(x=>x.includes('journal=gap')))
  const expected=[only.eventId,...post.map(x=>/eventId=([a-f0-9-]+)/.exec(x)![1])].sort()
  scan();scan()
  assert.deepEqual(readdirSync(join(root,'state/delivery-audit')).map(x=>x.replace('.json','')).sort(),expected)
  const gaps=join(root,'state/delivery-gaps')
  assert(!existsSync(gaps)||!readdirSync(gaps).length)
  rmSync(marker)
  scan();scan()
  assert.equal(readdirSync(gaps).length,1)
  console.log(JSON.stringify({reader:hash,epoch,preExcluded:rows.length-post.length,post:expected.length,
    logOnly:post.filter(x=>x.includes('journal=gap')).length,journalOnly:1,gapsAfterMarkerLoss:1}))
} finally {rmSync(root,{recursive:true,force:true})}
