// One transaction boundary for admission, dequeue and maintenance. No SQLite
// transaction spans an await, model call or process restart. Only bounded submit staging holds the writer.
import { configure, preflight, usedPages, scalar, type StoreOptions } from './submissionSchema.ts'
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { SendToPeerInput } from '../transport/index.ts'
import { pidStartToken } from '../supervisor/paths.ts'
import type { Runtime } from '../core/constants.ts'

export type Payload = {
  caller: { personality: string; runtime: Runtime }
  senderCwd: string
  cwd: string
  input: SendToPeerInput
  pinned?: { runtime: string; token: string; sentAt: string; taskId?: string }
}
export type State = 'queued' | 'sending' | 'delivered' | 'review' | 'cancelled'
export interface Receipt {
  requestId: string
  state: State | 'not-accepted' | 'conflict' | 'expired' | 'retryable' | 'blocked'
  reason?: string
  deliveryId?: string
  runtime?: string
}
export type Job = {
  requestId: string
  target: string
  created: number
  body: string
  held: number
  runtime?: string
  holdToken?: string
}
type Control = { worker: string; pid: number; started: string; pause: string; active: number; version: string }
const live = (pid: number, token?: string) => {
  if (pid <= 0) return false
  try {
    process.kill(pid, 0)
    const actual = token && pidStartToken(pid)
    return !actual || actual === token
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function sequence(id: string) {
  const m = /^v2:([1-9][0-9]{0,15}):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(id)
  return m && Number.isSafeInteger(+m[1]!) ? +m[1]! : 0
}
// Keep admission pressure and operator visibility inclusive of reviews.
// Only dispatch (including immediate-send ordering) uses this predicate.
const activeLane = "body IS NOT NULL AND state IN ('queued','sending')"
const capacity = (requestId: string): Receipt => ({ requestId, state: 'retryable', reason: 'capacity' })

export class SubmissionStore {
  private db: Database
  readonly storeId: string
  readonly stage: string
  private pages: number
  constructor(stateDir: string, opts: StoreOptions = {}) {
    const dir = join(stateDir, 'submission-v1')
    if (!opts.upgrade) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'queue.sqlite')
    this.stage = join(dir, 'incoming')
    preflight(file, this.stage)
    this.db = new Database(file, { create: !opts.upgrade, readwrite: true })
    try {
      chmodSync(file, 0o600)
      this.pages = configure(this.db, opts)
      this.storeId = (this.db.query('SELECT storeId FROM ledger').get() as { storeId: string }).storeId
    } catch (e) {
      this.db.close()
      throw e
    }
  }
  maxAccepted(owner: string) {
    return (this.db.query('SELECT n FROM watermarks WHERE owner=?').get(owner) as { n: number } | null)?.n ?? 0
  }
  close() {
    this.db.close()
  }
  control() {
    return this.db.query('SELECT * FROM workerControl WHERE singleton=1').get() as Control
  }
  workerAlive() {
    const c = this.control()
    return live(c.pid, c.started)
  }
  ready() {
    const c = this.control()
    return !c.pause && !!c.worker && live(c.pid, c.started)
  }
  register(version: string) {
    return this.db
      .transaction(() => {
        const c = this.control()
        if (live(c.pid, c.started)) throw Error('submission worker already running')
        rmSync(this.stage, { force: true })
        // No proof that a dead worker did NOT cross the native boundary.
        this.db.run("UPDATE requests SET state='review',reason='worker-lost' WHERE state='sending'")
        const worker = randomUUID()
        this.db.run('UPDATE workerControl SET worker=?, pid=?, started=?, active=0, version=?', [
          worker,
          process.pid,
          pidStartToken(process.pid) ?? '',
          version,
        ])
        return worker
      })
      .immediate()
  }
  unregister(worker: string) {
    this.db.run("UPDATE workerControl SET worker='',pid=0 WHERE worker=? AND active=0", [worker])
  }
  // Volatile requests (including immediate MCP/fleet sends) must finish
  // before switching binaries. New durable CLI admissions never need this.
  enter(worker: string) {
    if (!this.db.run("UPDATE workerControl SET active=active+1 WHERE worker=? AND pause=''", [worker]).changes) return
    return () => {
      this.db.run('UPDATE workerControl SET active=active-1 WHERE worker=? AND active>0', [worker])
    }
  }
  resumeVerified(version: string) {
    this.db
      .transaction(() => {
        const c = this.control()
        if (!c.pause || !c.worker || c.version !== version || !live(c.pid, c.started) || !this.drained(c.pause))
          throw Error('no idle paused worker of this version')
        if (c.pause !== 'legacy' && live(Number(c.pause.split(':')[0]), c.pause.split('|')[1]))
          throw Error('updater still active')
        this.resume(c.pause)
      })
      .immediate()
  }
  pause() {
    return this.db
      .transaction(() => {
        const c = this.control()
        if (c.pause && c.pause !== 'legacy' && live(Number(c.pause.split(':')[0]), c.pause.split('|')[1]))
          throw Error('maintenance already in progress')
        const id = process.pid + ':' + randomUUID() + '|' + (pidStartToken(process.pid) ?? '')
        if (!live(c.pid, c.started)) {
          this.db.run("UPDATE requests SET state='review',reason='worker-lost' WHERE state='sending'")
          this.db.run('UPDATE workerControl SET active=0')
        }
        this.db.run('UPDATE workerControl SET pause=?', [id])
        return { id, previous: c.pause, oldWorker: c.worker }
      })
      .immediate()
  }
  freeze(id: string) {
    if (!this.db.run("UPDATE workerControl SET pause='legacy' WHERE pause=?", [id]).changes)
      throw Error('lost maintenance ownership')
  }
  drained(id: string) {
    return !!this.db
      .query(
        `SELECT 1 FROM workerControl WHERE pause=? AND active=0
      AND NOT EXISTS(SELECT 1 FROM requests WHERE body IS NOT NULL AND state='sending')`,
      )
      .get(id)
  }
  resume(id: string, previous = '') {
    if (!id || !this.db.run('UPDATE workerControl SET pause=? WHERE pause=?', [previous, id]).changes)
      throw Error('lost maintenance ownership')
  }
  status(owner: string, requestId: string): Receipt {
    // Snapshot the record and counter together: a first admission racing
    // a miss is NOT evidence of eviction.
    return this.db.transaction((): Receipt => {
      const row = this.db
        .query('SELECT state,reason,runtime,deliveryId FROM requests WHERE owner=? AND requestId=?')
        .get(owner, requestId) as Receipt | null
      if (!row) {
        const n = sequence(requestId)
        if (n) {
          const high = this.maxAccepted(owner)
          if (n <= high) return { requestId, state: 'expired' }
          if (n > high + 1) return { requestId, state: 'blocked', reason: 'sequence' }
        }
        return { requestId, state: 'not-accepted', reason: 'unknown-id' }
      }
      return {
        requestId,
        state: row.state,
        reason: row.reason ?? undefined,
        runtime: row.runtime ?? undefined,
        deliveryId: row.deliveryId ?? undefined,
      }
    })()
  }
  release(owner: string, id: string) {
    return this.db
      .transaction(() => {
        this.db.run(
          `UPDATE requests SET released=1 WHERE owner=? AND requestId=?
        AND body IS NULL AND completed IS NOT NULL AND released=0`,
          [owner, id],
        )
        return this.status(owner, id)
      })
      .immediate()
  }
  private makeRoom(bytes: number) {
    // Bound growth for hold/review/proof metadata and index splits on
    // EVERY still-open row, not just the one about to be claimed.
    const active = scalar(this.db, 'SELECT count(*) FROM requests WHERE body IS NOT NULL')
    const need = 64 + 12 * (active + 1) + Math.ceil(bytes / 4080)
    while (usedPages(this.db) + need > this.pages) {
      if (
        !this.db.run(`DELETE FROM requests WHERE seq IN (
        SELECT seq FROM requests WHERE released=1 AND completed IS NOT NULL
        AND body IS NULL AND state IN ('delivered','cancelled','not-accepted')
        ORDER BY completed LIMIT 128)`).changes
      )
        return false
    }
    return true
  }
  // Only the daemon itself can allocate unsequenced IDs. A caller-supplied
  // v1 UUID must never come back as new work, even after its row is gone.
  admitLocal(owner: string, payload: Payload) {
    return this.insert(owner, randomUUID(), payload)
  }
  admit(owner: string, requestId: string, value: Payload | string, publish?: () => void): Receipt {
    if (!sequence(requestId)) return { requestId, state: 'expired' }
    return this.insert(owner, requestId, value, publish)
  }
  private insert(owner: string, requestId: string, value: Payload | string, publish?: () => void): Receipt {
    let reason = typeof value === 'string' ? value : undefined
    const body = JSON.stringify(value)
    const digest = createHash('sha256').update(body).digest('hex')
    const bytes = Buffer.byteLength(body)
    const n = sequence(requestId)
    if (bytes > 256 * 1024 || Buffer.byteLength(owner) > 128) {
      if (!n) return { requestId, state: 'not-accepted', reason: 'invalid-input' }
      reason = 'invalid-input'
    }
    try {
      return this.db
        .transaction((): Receipt => {
          const prior = this.db.query('SELECT owner,digest,state FROM requests WHERE requestId=?').get(requestId) as {
            owner: string
            digest: string
            state: string
          } | null
          if (prior) {
            if (prior.owner !== owner || (prior.state !== 'not-accepted' && prior.digest !== digest))
              return { requestId, state: 'conflict' }
            return this.status(owner, requestId)
          }
          if (n && n !== this.maxAccepted(owner) + 1) return this.status(owner, requestId)
          if (this.control().pause === 'legacy') throw Error('submissions frozen for legacy recovery')
          if (!this.makeRoom(reason ? 0 : bytes)) return capacity(requestId)
          if (n) this.db.run('INSERT OR REPLACE INTO watermarks(owner,n) VALUES(?,?)', [owner, n])
          const target = typeof value === 'string' ? '' : value.input.personality
          this.db.run(
            `INSERT INTO requests(requestId,owner,target,digest,body,created,state,released)
          VALUES(?,?,?,?,?,?,'queued',?)`,
            [requestId, owner, target, digest, reason ? null : body, Date.now(), n ? 0 : 1],
          )
          if (reason) {
            this.db.run("UPDATE requests SET state='not-accepted',reason=? WHERE requestId=?", [reason, requestId])
            return { requestId, state: 'not-accepted', reason }
          }
          // BEGIN IMMEDIATE owns the single crash-reusable stage until rename.
          // No publication for duplicates, fenced ids or capacity refusals.
          publish?.()
          return { requestId, state: 'queued' }
        })
        .immediate()
    } catch (e) {
      if (['SQLITE_FULL', 'SQLITE_BUSY', 'ENOSPC'].includes((e as any).code)) return capacity(requestId)
      throw e
    }
  }
  depth(target: string) {
    return (
      this.db.query(`SELECT count(*) AS n FROM requests WHERE target=? AND ${activeLane}`).get(target) as {
        n: number
      }
    ).n
  }
  heads() {
    return this.db
      .query(
        `SELECT requestId,target,created,body,held,runtime,holdToken FROM requests WHERE body IS NOT NULL AND state='queued'
      AND seq IN (SELECT min(seq) FROM requests WHERE ${activeLane} GROUP BY target) ORDER BY seq`,
      )
      .all() as Job[]
  }
  claim(worker: string, id: string) {
    return !!this.db.run(
      `UPDATE requests SET state='sending' WHERE requestId=? AND state='queued'
      AND EXISTS(SELECT 1 FROM workerControl WHERE worker=? AND pause='')
      AND NOT EXISTS(SELECT 1 FROM requests old WHERE old.target=requests.target AND ${activeLane} AND old.seq<requests.seq)`,
      [id, worker],
    ).changes
  }
  retryBeforeInput(worker: string, id: string) {
    // Worker metadata only; the original admission digest is never changed.
    return !!this.db.run(
      `UPDATE requests SET state='queued',reason='retry-before-input',body=json_set(body,'$.retried',1)
       WHERE requestId=? AND state='sending' AND json_extract(body,'$.retried') IS NULL
       AND EXISTS(SELECT 1 FROM workerControl WHERE worker=?)`,
      [id, worker],
    ).changes
  }
  hold(worker: string, id: string, runtime: string, token: string) {
    if (Buffer.byteLength(runtime) > 64 || Buffer.byteLength(token) > 256) throw Error('invalid hold metadata')
    if (
      !this.db.run(
        `UPDATE requests SET state='queued',held=max(1,held),runtime=?,holdToken=?,reason='composer-occupied'
      WHERE requestId=? AND state='sending' AND EXISTS(SELECT 1 FROM workerControl WHERE worker=?)`,
        [runtime, token, id, worker],
      ).changes
    )
      throw Error('stale submission claim')
  }
  warn(id: string) {
    return !!this.db.run("UPDATE requests SET held=2 WHERE requestId=? AND state='queued' AND held=1", [id]).changes
  }
  finish(
    worker: string,
    id: string,
    state: 'review' | 'delivered',
    reason?: string,
    runtime?: string,
    deliveryId?: string,
    nativeHash?: string,
  ) {
    if (nativeHash && !/^[a-f0-9]{64}$/.test(nativeHash)) throw Error('invalid native hash')
    if ([reason, runtime, deliveryId].some((v) => v && Buffer.byteLength(v) > 128))
      throw Error('invalid result metadata')
    if (
      !this.db.run(
        `UPDATE requests SET state=?,reason=?,runtime=?,deliveryId=?,
      holdToken=NULL,body=CASE WHEN ?='delivered' THEN NULL WHEN ? IS NOT NULL THEN json_set(body,'$.nativeHash',?) ELSE body END
      WHERE requestId=? AND state='sending' AND EXISTS(SELECT 1 FROM workerControl WHERE worker=?)`,
        [
          state,
          reason ?? null,
          runtime ?? null,
          deliveryId ?? null,
          state,
          nativeHash ?? null,
          nativeHash ?? null,
          id,
          worker,
        ],
      ).changes
    )
      throw Error('stale submission claim')
  }
  outstanding() {
    return this.db
      .query(
        'SELECT requestId,target,runtime,deliveryId,created,reason,state FROM requests WHERE body IS NOT NULL ORDER BY seq',
      )
      .all()
  }
  orphanClaims(running: ReadonlyMap<string, unknown>) {
    const claims = this.db.query("SELECT requestId FROM requests WHERE body IS NOT NULL AND state='sending'").all() as {
      requestId: string
    }[]
    return claims.filter((row) => !running.has(row.requestId))
  }
  reviewIds() {
    return (
      this.db.query("SELECT requestId FROM requests WHERE state='review' AND body IS NOT NULL ORDER BY seq").all() as {
        requestId: string
      }[]
    ).map((r) => r.requestId)
  }
  review(id: string) {
    return this.db
      .query(
        `SELECT requestId,target,created,runtime,reason,deliveryId,body FROM requests
       WHERE requestId=? AND state='review' AND body IS NOT NULL`,
      )
      .get(id) as
      | (Pick<Job, 'requestId' | 'target' | 'created' | 'runtime' | 'body'> & { reason: string; deliveryId?: string })
      | null
  }
  resolveNativeHash(id: string, hash: string) {
    return !!this.db.run(
      `UPDATE requests SET state='delivered',body=NULL,reason=NULL WHERE requestId=? AND state='review'
       AND runtime='claude' AND reason='native-unconfirmed' AND json_extract(body,'$.nativeHash')=?`,
      [id, hash],
    ).changes
  }
  resolve(id: string, state: 'delivered' | 'cancelled', proof?: string) {
    return !!this.db.run(
      `UPDATE requests SET state=?,body=NULL,reason=? WHERE requestId=? AND state='review'
      AND (? IS NULL OR (deliveryId=? AND reason='native-pending'))`,
      [state, proof ? null : 'operator', id, proof ?? null, proof ?? null],
    ).changes
  }
}
