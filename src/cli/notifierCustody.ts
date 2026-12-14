// One irreversible claim per work. No transaction spans a native send; once claimed,
// even a process death without an ACK means reconciliation, NEVER a second paste.
import { privateDB } from '../daemon/failureJournal.ts'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { activeCodexAccountPark, configuredAccount, incidentDir } from '../lifecycle/accountlimit.ts'
import { hostingMatchesAuth } from '../daemon/quotaRecovery.ts'
import { providerFailure } from '../lifecycle/failover.ts'
import { readLimitPark } from '../lifecycle/limitpark.ts'
import { appendDeliveryEvent } from '../daemon/deliverylog.ts'
import { deliveryOriginFields, isDeliveryUuid } from '../core/deliveryOrigin.ts'
import type { LifecycleConfig } from '../lifecycle/index.ts'
import type { Control } from './notifierOrigin.ts'
import { isEphemeralPeer } from '../lifecycle/index.ts'
import { readAcceptance } from '../launch/acceptanceStore.ts'

type Status = 'prepared' | 'unknown' | 'accepted' | 'rejected'
type Reply = { version: 2; workId: string; attemptId: string; status: Status; incidentId?: string; retryAtMs?: number; independentTarget?: string }
type Attempt = { request: string; reply: Reply; at: number; target: string; from: string; origin: string }
type Config = LifecycleConfig
type Request = { cfg: Config; env: NodeJS.ProcessEnv; target: string; from: string; meta: Control; now?: () => number }

function endpoint({ cfg, env, now = Date.now }: Request, name: string) {
  const p = findPeer(readPeersIndex({ env }), name)
  if (!p || p.intelligence !== 'artificial') return
  const identity = p.runtime + '-' + p.personality
  const auth = p.runtime === 'codex' && configuredAccount(p.cwd, env)
  const key = auth && hostingMatchesAuth(identity, p.cwd, auth, env) ? auth.key : undefined
  const park = p.runtime === 'codex' ? activeCodexAccountPark(cfg, p.cwd, now(), env) : undefined
  const until = Math.max(park?.resetsAtMs ?? 0, readLimitPark(cfg, identity)?.resetsAtMs ?? 0, providerFailure(cfg, identity)?.retryAtMs ?? 0)
  return { identity, ephemeral:isEphemeralPeer(p.cwd), key, incidentId: park?.incidentId, until, runtime: p.runtime, stopped: existsSync(join(cfg.stateDir, identity + '.stopped')) }
}

function independent(r: Request, primary: string, alternate: string) {
  const a = endpoint(r, primary), b = endpoint(r, alternate), now = (r.now ?? Date.now)()
  return a?.stopped && a.until <= now && b && !b.ephemeral && !b.stopped && b.until <= now && a.key && b.key && a.key !== b.key
}

// Recheck historical overlap as well as today's live breaker: a reset is not
// authorization to flush yesterday's diagnostics.
export function monitorAllowed(r: Request): boolean {
  try {
    const e = endpoint(r, r.target), t = (r.now ?? Date.now)(), start = r.meta.createdMs
    if (!start || start > t || t - start >= 15000 || !e?.key || e.stopped || e.until > t) return false
    const dir = incidentDir(r.cfg)
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const x = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (!isDeliveryUuid(x.incidentId) || !Array.isArray(x.identities) || !Number.isFinite(x.fromMs) || !Number.isFinite(x.untilMs)) return false
      if (x.identities.includes(e.identity) && x.fromMs <= t && start < x.untilMs) return false
    }
    return true
  } catch { return false }
}

export async function notifierCustody(r: Request, verb: 'notifier-prepare'|'notifier-submit'|'notifier-lookup',
  submit: (runtime: string, valid: () => boolean) => Promise<void>): Promise<Reply> {
  const { cfg, meta, from, target, env, now = Date.now } = r
  const { correlationId: workId, deliveryId: attemptId, origin } = meta
  const monitor = origin === 'notifier.monitor'
  const unknown: Reply = { version: 2, workId, attemptId, status: 'unknown' }
  const path = join(cfg.stateDir, 'notifier-custody.sqlite')
  if (verb !== 'notifier-prepare' && !existsSync(path)) return unknown
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  const db = privateDB(path)
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL')
    if (verb === 'notifier-prepare') db.exec('CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY, work TEXT NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS by_work ON attempts(work)')
    const request = JSON.stringify([from, target, meta])
    let dispatch: { runtime: string; valid: () => boolean } | undefined
    const save = (a: Attempt) => {
      db.query('UPDATE attempts SET data=? WHERE id=?').run(JSON.stringify(a), attemptId)
      return a.reply
    }
    const result = db.transaction((): Reply => {
      const row = db.query('SELECT data FROM attempts WHERE id=?').get(attemptId) as {data:string}|null
      const a: Attempt | undefined = row && JSON.parse(row.data) || undefined
      if (!a) {
        if (verb !== 'notifier-prepare') return unknown
        const prev = db.query('SELECT data FROM attempts WHERE work=? ORDER BY rowid DESC LIMIT 1').get(workId) as {data:string}|null
        const last: Attempt | undefined = prev && JSON.parse(prev.data) || undefined
        if (last && (last.from !== from || last.reply.status !== 'rejected')) return unknown
        if (origin === 'notifier.trigger_fallback') {
          if (!last || last.reply.independentTarget !== target || !independent(r,last.target,target)) return unknown
        } else if (last && (!last.reply.retryAtMs || now() < last.reply.retryAtMs || last.target !== target || last.origin !== origin || monitor)) return unknown
        const reply: Reply = { ...unknown, status: 'prepared' }
        db.query('INSERT INTO attempts VALUES(?,?,?)').run(attemptId, workId, JSON.stringify({ request, reply, at: now(), target, from, origin }))
        return reply
      }
      if (a.request !== request) return unknown
      if (a.reply.status === 'unknown' && verb === 'notifier-lookup') {
        const receipt = readAcceptance(cfg.supervisorRunDir ?? join(cfg.stateDir,'..','supervisor'), attemptId)
        if (receipt?.status === 'delivered' && receipt.deliveryOrigin?.correlationId === workId && receipt.deliveryOrigin.deliveryId === attemptId) {
          a.reply.status = 'accepted'
          return save(a)
        }
      }
      if (a.reply.status !== 'prepared' || verb === 'notifier-prepare') return a.reply
      const reject = (fields: Partial<Reply>, cause: string) => {
        a.reply = { ...unknown, ...fields, status: 'rejected' }
        appendDeliveryEvent(cfg.eventLogDir, { ev:'delivery', path:'cli', caller:from, to:target, ok:'false', cause,
          incidentId:a.reply.incidentId, ...deliveryOriginFields(meta) }, {env})
        return save(a)
      }
      const primary = origin === 'notifier.trigger_forward'
      if (verb === 'notifier-lookup') return reject(primary ? {retryAtMs:now()+60000} : {}, 'fenced')
      if (meta.untilMs <= now()) return reject({}, 'expired')
      const e = endpoint(r, target)
      if (!e) return reject({},'invalid_target')
      if (e.until > now()) return reject({ incidentId:e.incidentId, ...(primary ? {retryAtMs:e.until} : {}) },'park')
      if (e.stopped) return reject(primary && meta.fallback && independent(r,target,meta.fallback)
        ? {independentTarget:meta.fallback} : {}, 'local_stopped')
      const prev = origin === 'notifier.trigger_fallback' ? db.query('SELECT data FROM attempts WHERE work=? AND id!=? ORDER BY rowid DESC LIMIT 1').get(workId,attemptId) as {data:string}|null : null
      const original = prev && JSON.parse(prev.data).target
      const valid = () => {
        const current = endpoint(r,target)
        return now() < meta.untilMs && !!current && current.identity === e.identity && !current.stopped && current.until <= now() &&
          (origin !== 'notifier.trigger_fallback' || !!original && !!independent(r, original, target)) &&
          (!monitor || monitorAllowed(r))
      }
      if (!valid()) return reject({}, 'guard')
      dispatch = { runtime:e.runtime, valid }
      a.reply = unknown
      return save(a)
    }).immediate()
    if (!dispatch) return result
    try { await submit(dispatch.runtime, dispatch.valid) } catch { return unknown }
    const accepted: Reply = { ...unknown, status:'accepted' }
    db.query('UPDATE attempts SET data=json_set(data,\'$.reply.status\',\'accepted\') WHERE id=?').run(attemptId)
    return accepted
  } finally { db.close() }
}
