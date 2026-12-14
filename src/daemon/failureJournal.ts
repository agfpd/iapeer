import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { deliveryOriginFields, isDeliveryUuid, type DeliveryOrigin } from '../core/deliveryOrigin.ts'
import { writeFileAtomic } from '../storage/index.ts'

type Fields = Record<string,string|number|undefined>
const reasons = ['park','local_stopped','expired','guard','invalid_target','fenced']
const outcomes = ['delivery','inflight-interrupted','inflight-undelivered','composer-delivery']
const retention = 7 * 86400000

export function privateDB(path: string) {
  mkdirSync(dirname(path), {recursive:true, mode:0o700})
  closeSync(openSync(path,'a',0o600))
  const db = new Database(path)
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL')
    return db
  } catch (e) { db.close(); throw e }
}

export function pruneFailures(db: Database, now: number) {
  const cutoff = db.query('SELECT MAX(seq) AS n FROM failures WHERE seq <= (SELECT seq FROM failures ORDER BY seq DESC LIMIT 1 OFFSET 10000) OR atMs < ?').get(now-retention) as {n:number|null}
  if (cutoff.n !== null) {
    db.run(`INSERT INTO retention(auditEpoch,prunedThrough)
      SELECT auditEpoch,MAX(seq) FROM failures WHERE auditEpoch IS NOT NULL AND
        (seq <= (SELECT seq FROM failures ORDER BY seq DESC LIMIT 1 OFFSET 10000) OR atMs < ?)
      GROUP BY auditEpoch ON CONFLICT(auditEpoch) DO UPDATE SET prunedThrough=max(prunedThrough,excluded.prunedThrough)`,[now-retention])
    db.run('UPDATE meta SET prunedThrough=max(prunedThrough,?)', [cutoff.n])
    db.run('DELETE FROM failures WHERE seq <= (SELECT seq FROM failures ORDER BY seq DESC LIMIT 1 OFFSET 10000) OR atMs < ?', [now-retention])
  }
}

export function recordFailure(dir:string, f:Fields, atMs:number): Fields | undefined {
  if (f.ok !== 'false' || !outcomes.includes(String(f.ev))) return
  const eventId = randomUUID()
  const origin = deliveryOriginFields(f as unknown as DeliveryOrigin).origin ?? (f.caller === 'core-iapeer-system' ? 'core' : 'ordinary')
  const cause = reasons.includes(String(f.cause)) ? String(f.cause) : 'unknown'
  const incidentId = isDeliveryUuid(f.incidentId) ? f.incidentId : undefined
  const deliveryId = isDeliveryUuid(f.deliveryId) ? f.deliveryId : undefined
  // One read linearizes registration for BOTH sinks, even if bootstrap or
  // rotation happens while SQLite is committing.
  let auditEpoch:string|undefined
  try {
    const marker=readFileSync(join(dir,'delivery-audit.epoch'),'utf8').trim()
    if (!isDeliveryUuid(marker)) throw Error('invalid epoch')
    auditEpoch=marker
  } catch(e:any) { if(e.code!=='ENOENT') auditGap(dir,true,atMs) }
  const common = {auditEpoch,eventId, cause, incidentId, deliveryId, auditOrigin:origin}
  try {
    const db = privateDB(join(dir,'delivery-failures.sqlite'))
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS meta(generation TEXT,prunedThrough INTEGER);
          CREATE TABLE IF NOT EXISTS failures(seq INTEGER PRIMARY KEY AUTOINCREMENT,eventId TEXT UNIQUE,atMs INTEGER,outcome TEXT,reason TEXT,origin TEXT,incidentId TEXT,deliveryId TEXT,auditEpoch TEXT);
          CREATE TABLE IF NOT EXISTS retention(auditEpoch TEXT PRIMARY KEY,prunedThrough INTEGER);
          PRAGMA user_version=1`)
        if (!db.query("SELECT 1 FROM pragma_table_info('failures') WHERE name='auditEpoch'").get())
          db.exec('ALTER TABLE failures ADD COLUMN auditEpoch TEXT')
        db.run('INSERT INTO meta SELECT ?,0 WHERE NOT EXISTS (SELECT 1 FROM meta)',[randomUUID()])
        db.run('INSERT INTO failures(eventId,atMs,outcome,reason,origin,incidentId,deliveryId,auditEpoch) VALUES(?,?,?,?,?,?,?,?)',
          [eventId,atMs,f.ev!,cause,origin,incidentId??null,deliveryId??null,auditEpoch??null])
        pruneFailures(db,atMs)
      }).immediate()
    } finally { db.close() }
    return {...common,journal:'ok'}
  } catch { return {...common,journal:'gap'} }
}

// Only use a cfg-shaped log root; never guess a host root from the shell.
export function auditGap(dir:string, failed:boolean, now:number) {
  if (failed) try { process.stderr.write('iapeer delivery-audit-gap: both failure sinks unavailable\n') } catch {}
  if (basename(dir)!=='iapeer' || basename(dirname(dir))!=='logs') return
  const gaps=join(dir,'../../state/delivery-gaps'), marker=join(gaps,'.open')
  try {
    if (!failed) { if (existsSync(marker)) rmSync(marker); return }
    mkdirSync(gaps,{recursive:true,mode:0o700})
    try { writeFileSync(marker,JSON.stringify({version:1,gapId:randomUUID(),createdMs:now}),{flag:'wx',mode:0o600}) } catch {}
    const data=readFileSync(marker,'utf8'), {gapId}=JSON.parse(data)
    if (isDeliveryUuid(gapId)) writeFileAtomic(join(gaps,gapId+'.json'),data)
  } catch { /* No durable surface is guaranteed while storage is down. */ }
}
