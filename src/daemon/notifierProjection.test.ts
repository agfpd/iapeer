import { test,expect } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,readdirSync,statSync } from 'node:fs'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { NoticeBoard } from './notices.ts'
import { projectNotifier,provisional } from './notifierProjection.ts'
import { appendDeliveryEvent } from './deliverylog.ts'
import { privateDB,recordFailure,pruneFailures } from './failureJournal.ts'
const DAY=86400000
function sandbox(run:(root:string)=>void) {
  const root=mkdtempSync('/tmp/nu-project-')
  try {run(root)} finally {rmSync(root,{recursive:true,force:true})}
}
test('two sources, >1h silence, fresh boards, same-ms revisions, independent causes and terminal retention',()=>sandbox(root=>{
  const cfg=loadLifecycleConfig({HOME:root,IAPEER_ROOT:root})
  let t=Date.now()
  const read=()=>{
    const board=new NoticeBoard({now:()=>t})
    projectNotifier(cfg,board,t)
    expect(JSON.stringify(board.list())).not.toContain('DO_NOT_LEAK')
    return board.list()
  }
  const write=(workId:string,state:string,canonicalIncidentId?:string,dir='delivery-audit')=>{
    mkdirSync(join(root,'state',dir),{recursive:true})
    writeFileSync(join(root,'state',dir,workId+'.json'),JSON.stringify({version:1,workId,createdMs:t,updatedMs:t,state,
      incidentId:provisional,canonicalIncidentId,raw:'DO_NOT_LEAK'}))
  }
  const a=randomUUID(),b=randomUUID(),c=randomUUID(),first=randomUUID(),second=randomUUID()
  write(a,'unknown')
  const id=read()[0]!.id
  t+=4000000
  write(b,'waiting',undefined,'notifier-undelivered')
  expect(read().map(n=>[n.id,n.revision,n.unclassified])).toEqual([[id,2,2]])
  write(a,'accepted',first)
  expect(read().map(n=>[n.id,n.revision,n.unclassified,n.recovered])).toEqual([[id,3,1,false]])
  write(b,'waiting',second,'notifier-undelivered')
  write(c,'unknown')
  const split=read()
  expect(split).toHaveLength(2)
  expect(split.find(n=>n.id===id)?.unclassified).toBe(1)
  write(c,'accepted',second)
  write(b,'expired',second,'notifier-undelivered')
  const last=read()
  expect(last.find(n=>n.id===id)?.recovered).toBe(true)
  expect(last.find(n=>n.id!==id)?.counts).toEqual({expired:1,accepted:1,unknown:0,waiting:0})
  expect(read()).toEqual(last)
  t+=DAY
  expect(read()).toEqual([])
  expect(read()).toEqual([])
  write(randomUUID(),'unknown')
  expect(read().map(n=>n.unclassified)).toEqual([1])
  expect(read()[0]!.id).not.toBe(id)
}))

test('journal crash boundary, retention watermark, contention/log-only, journal-only, double sink gap, generation',()=>sandbox(root=>{
  const dir=join(root,'logs/iapeer'),path=join(dir,'delivery-failures.sqlite'),log=join(dir,'delivery.log')
  const f={ev:'delivery',ok:'false',topic:'notifier.monitor',err:'SECRET'}
  const now=Date.now()
  const event=recordFailure(dir,f,now)!
  expect(event.journal).toBe('ok')
  expect(statSync(path).mode&0o777).toBe(0o600)
  const db=privateDB(path)
  const meta=()=>db.query('select * from meta').get() as any
  const generation=meta().generation
  expect(db.query('select eventId,origin from failures').all()).toEqual([{eventId:event.eventId,origin:'ordinary'}])
  expect(readFileSync(path).includes('SECRET')).toBe(false)
  db.exec('BEGIN EXCLUSIVE')
  try {
    appendDeliveryEvent(dir,f)
    expect(readFileSync(log,'utf8')).toMatch(/eventId=[0-9a-f-]+ .*journal=gap/)
  } finally {db.exec('ROLLBACK')}
  rmSync(log);mkdirSync(log)
  appendDeliveryEvent(dir,f)
  expect(db.query('select count(*) n from failures').get()).toEqual({n:2})
  db.transaction(()=>pruneFailures(db,now+8*DAY)).immediate()
  expect(meta().prunedThrough).toBe(2)
  expect(db.query('select * from failures').all()).toEqual([])
  db.close()
  rmSync(path);mkdirSync(path)
  appendDeliveryEvent(dir,f);appendDeliveryEvent(dir,f)
  const gaps=join(root,'state/delivery-gaps')
  expect(readdirSync(gaps).filter(x=>x.endsWith('.json'))).toHaveLength(1)
  rmSync(path,{recursive:true})
  appendDeliveryEvent(dir,f)
  const again=privateDB(path)
  expect((again.query('select * from meta').get() as any).generation).not.toBe(generation)
  again.close()
  const board=new NoticeBoard()
  projectNotifier(loadLifecycleConfig({HOME:root,IAPEER_ROOT:root}),board)
  expect(board.list().map(n=>n.kind)).toEqual(['delivery-audit-gap'])
  expect(board.list()[0]?.recovered).toBeUndefined()
}))

test('one epoch per event, independent retention even after old rows are pruned and new journal is locked',()=>sandbox(root=>{
  const dir=join(root,'logs/iapeer'), file=join(dir,'delivery-failures.sqlite'), epoch=randomUUID()
  const at=Date.now(), f={ev:'delivery',ok:'false'}
  recordFailure(dir,f,at-6*DAY)
  writeFileSync(join(dir,'delivery-audit.epoch'),epoch+'\n')
  appendDeliveryEvent(dir,f,{nowMs:at})
  const db=privateDB(file)
  try {
    expect(db.query('SELECT auditEpoch FROM failures ORDER BY seq').all()).toEqual([{auditEpoch:null},{auditEpoch:epoch}])
    db.transaction(()=>pruneFailures(db,at+2*DAY)).immediate()
    expect(db.query('SELECT * FROM retention').all()).toEqual([])
    db.transaction(()=>pruneFailures(db,at+8*DAY)).immediate()
    expect(db.query('SELECT * FROM retention').all()).toEqual([{auditEpoch:epoch,prunedThrough:2}])
    db.exec('BEGIN EXCLUSIVE')
    appendDeliveryEvent(dir,f)
    db.exec('ROLLBACK')
    const rows=readFileSync(join(dir,'delivery.log'),'utf8').trim().split('\n')
    expect(rows.every(x=>x.includes('auditEpoch='+epoch))).toBe(true)
    expect(rows[1]).toContain('journal=gap')
  } finally { db.close() }
}))
