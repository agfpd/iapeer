import { existsSync, mkdirSync, readdirSync, readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { incidentDir } from '../lifecycle/accountlimit.ts'
import type { LifecycleConfig } from '../lifecycle/index.ts'
import { readAcceptance } from '../launch/acceptanceStore.ts'
import type { Notice, NoticeBoard } from './notices.ts'
import { privateDB } from './failureJournal.ts'

export const provisional = '00000000-0000-4000-8000-000000000001'
const DAY = 86400000
const ACTIVE = 8640000000000000
type State = 'unknown'|'waiting'|'expired'|'accepted'
type Fact = { card?:string; workId:string; cause:string; state:State; createdMs:number; updatedMs:number }
type Card = { id:string; cause?:string; revision:number; lastMs:number; createdMs:number; expiresMs:number; retired?:boolean; fingerprint:string }
type Snapshot = { watchdog?:{incidentId:string; createdMs:number; updatedMs:number; restored:boolean}; facts: Record<string, Fact>; cards: Card[]; carrier?:string }
const validTime = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n)>0 && Number(n)<ACTIVE-DAY

function* files(dir: string) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || !isDeliveryUuid(name.slice(0,-5))) continue
    const path = join(dir,name)
    try {
      const st = lstatSync(path)
      if (!st.isFile() || st.size>4096) continue
      const x = JSON.parse(readFileSync(path,'utf8'))
      if (x.version === 1 && validTime(x.createdMs)) yield { x, key:name.slice(0,-5) }
    } catch { /* a concurrent GC or malformed projection is not a resolution */ }
  }
}

function collect(cfg:LifecycleConfig,s:Snapshot) {
  for (const dir of ['notifier-undelivered','delivery-audit']) {
    for (const {x,key} of files(join(cfg.stateDir,'..',dir))) {
      if (x.workId!==key || !isDeliveryUuid(x.incidentId) || !validTime(x.updatedMs) ||
          !['unknown','waiting','expired','accepted'].includes(x.state)) continue
      const old = s.facts[key]
      if (old && old.updatedMs > x.updatedMs) continue
      let state:State = x.state
      if (dir==='delivery-audit' && state==='unknown' && isDeliveryUuid(x.deliveryId)) {
        const receipt=readAcceptance(cfg.supervisorRunDir ?? join(cfg.stateDir,'..','supervisor'),x.deliveryId)
        if (receipt?.status==='delivered') state='accepted'
      }
      const cause = isDeliveryUuid(x.canonicalIncidentId) ? x.canonicalIncidentId : x.incidentId
      s.facts[key]={card:old?.card,workId:key, cause:old && old.cause!==provisional ? old.cause : cause,
        state:old?.state==='accepted' ? 'accepted' : state, createdMs:x.createdMs, updatedMs:x.updatedMs}
    }
  }
}

function project(cfg:LifecycleConfig,s:Snapshot,now:number) {
  const result:Notice[]=[]
  for (const c of s.cards) if (c.expiresMs<=now) c.retired=true
  let carrier=s.cards.find(c=>c.id===s.carrier && !c.retired)
  carrier ??= s.cards.find(c=>!c.retired)
  const groups = new Map<Card,Fact[]>()
  const fresh = (cause?:string) => {
    const c:Card={id:'nu-'+randomUUID(),cause,revision:0,createdMs:now,lastMs:now,expiresMs:ACTIVE,fingerprint:''}
    s.cards.push(c)
    return c
  }
  const facts = Object.values(s.facts).sort((a,b)=>a.createdMs-b.createdMs || a.workId.localeCompare(b.workId))
  for (const f of facts) {
    // A terminal snapshot is not a new event after expiry, even if the source
    // file remains on disk for seven days or the wall clock subsequently rolls back.
    if (f.state==='accepted'||f.state==='expired') {
      if (f.card && s.cards.some(c=>c.id===f.card && c.retired)) continue
      if (!f.card && f.updatedMs+DAY<=now) continue
    }
    let c:Card | undefined
    if (f.cause===provisional) c = carrier ??= fresh()
    else {
      c=s.cards.find(c=>c.cause===f.cause)
      if (!c && carrier && !carrier.cause) { carrier.cause=f.cause; c=carrier }
      c ??= fresh(f.cause)
      carrier ??= c
    }
    f.card=c.id
    const group=groups.get(c) ?? []
    group.push(f)
    groups.set(c,group)
  }
  s.carrier=carrier?.id
  for (const [c,items] of groups) {
    const counts={waiting:0,unknown:0,expired:0,accepted:0}
    let unclassified=0, updatedMs=0
    for (const f of items) {
      counts[f.state]++
      if (f.cause===provisional) unclassified++
      updatedMs=Math.max(updatedMs,f.updatedMs)
    }
    const active=counts.unknown+counts.waiting>0
    const recovered=!active && counts.expired===0
    const fingerprint=JSON.stringify([counts,unclassified])
    if (c.fingerprint!==fingerprint) {
      c.revision++
      c.fingerprint=fingerprint
      c.lastMs=now
      c.expiresMs=active ? ACTIVE : updatedMs+DAY
      c.retired=c.expiresMs<=now
    }
    if (c.retired) continue
    const summary='Доставка сигналов: ждут '+counts.waiting+', неизвестно '+counts.unknown+', не доставлено '+counts.expired+', принято '+counts.accepted
    result.push({ id:c.id,kind:'notifier-undelivered',audience:'owner',runtime:'notifier',personality:'notifier',
      revision:c.revision, counts, unclassified, recovered, count:items.length, errorType:'undelivered',dedupKey:c.id,
      createdMs:c.createdMs,lastMs:c.lastMs,expiresMs:c.expiresMs,summary,
      content:summary+'. Из них с неустановленной причиной: '+unclassified+'. Приём не означает выполнение.' })
  }
  for (const {x,key} of files(join(cfg.stateDir,'..','delivery-gaps'))) {
    if (key!==x.gapId || x.createdMs+DAY<=now) continue
    const summary='Пробел в журнале доставки сигналов. Данные о доставке могут быть неполными.'
    result.push({id:'gap-'+key,kind:'delivery-audit-gap',audience:'owner',runtime:'notifier',personality:'notifier',
      revision:1,count:1,errorType:'audit_gap',dedupKey:'gap-'+key,createdMs:x.createdMs,lastMs:x.createdMs,
      expiresMs:x.createdMs+DAY,summary,content:summary})
  }
  // One writer (Doc); retain the last observation through transient read failures.
  try {
    const path=join(cfg.stateDir,'..','notifier-watchdog','status.json')
    const st=lstatSync(path)
    if (st.isFile() && st.size<=4096) {
      const x=JSON.parse(readFileSync(path,'utf8'))
      if (x.version===1 && isDeliveryUuid(x.incidentId) && validTime(x.createdMs) && validTime(x.updatedMs)
          && (x.state==='silent'||x.state==='restored') && (!s.watchdog || x.updatedMs>=s.watchdog.updatedMs)
          && !(s.watchdog?.incidentId===x.incidentId && s.watchdog?.restored && x.state==='silent')) {
        s.watchdog={incidentId:x.incidentId,createdMs:x.createdMs,updatedMs:x.updatedMs,restored:x.state==='restored'}
      }
    }
  } catch { /* missing != recovered */ }
  const w=s.watchdog
  if (w && (!w.restored || now<w.updatedMs+DAY)) {
    const summary=w.restored?'Журнал iapeer-monitor снова обновляется':'Журнал iapeer-monitor не обновляется более 10 минут или недоступен'
    result.push({id:'ms-'+w.incidentId,kind:'monitor-silent',audience:'owner',runtime:'notifier',personality:'notifier',
      revision:w.restored?2:1,recovered:w.restored,count:1,errorType:'monitor_silent',dedupKey:'ms-'+w.incidentId,
      createdMs:w.createdMs,lastMs:w.updatedMs,expiresMs:w.restored?w.updatedMs+DAY:ACTIVE,summary,content:summary})
  }
  return result
}

export function projectNotifier(cfg:LifecycleConfig,board:NoticeBoard,now=Date.now()) {
  mkdirSync(incidentDir(cfg),{recursive:true,mode:0o700})
  const db=privateDB(join(cfg.stateDir,'notice-projection.sqlite'))
  try {
    db.exec('CREATE TABLE IF NOT EXISTS projection(id INTEGER PRIMARY KEY,body TEXT NOT NULL)')
    const notices=db.transaction(()=>{
      const previous=db.query('SELECT body FROM projection WHERE id=1').get() as {body:string}|null
      const s:Snapshot=previous ? JSON.parse(previous.body) : {facts:{},cards:[]}
      collect(cfg,s)
      const next=project(cfg,s,now)
      const body=JSON.stringify(s)
      if (body!==previous?.body) db.run('INSERT OR REPLACE INTO projection VALUES(1,?)',[body])
      return next
    }).immediate()
    board.replaceProjection(notices)
  } finally { db.close() }
}
