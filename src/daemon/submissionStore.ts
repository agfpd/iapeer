// One transaction boundary for admission, dequeue and maintenance. No SQLite
// transaction spans an await, model call, filesystem copy or process restart.
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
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
  state: State | 'not-accepted' | 'conflict'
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

export class SubmissionStore {
  private db: Database
  constructor(stateDir: string) {
    const dir = join(stateDir, 'submission-v1')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'queue.sqlite')
    this.db = new Database(file, { create: true, readwrite: true })
    try {
      chmodSync(file, 0o600)
      this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS control (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), worker TEXT NOT NULL,
          pid INTEGER NOT NULL, started TEXT NOT NULL, pause TEXT NOT NULL, active INTEGER NOT NULL, version TEXT NOT NULL
        );
        INSERT OR IGNORE INTO control VALUES(1,'',0,'','',0,'');
        CREATE TABLE IF NOT EXISTS jobs (
          seq INTEGER PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
          target TEXT NOT NULL, digest TEXT NOT NULL, body TEXT, created INTEGER NOT NULL,
          state TEXT NOT NULL, reason TEXT, runtime TEXT, deliveryId TEXT UNIQUE, holdToken TEXT, held INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS waiting ON jobs(target,seq) WHERE body IS NOT NULL`)
    } catch (e) {
      this.db.close()
      throw e
    }
  }
  close() {
    this.db.close()
  }
  control() {
    return this.db.query('SELECT * FROM control WHERE singleton=1').get() as Control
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
        // No proof that a dead worker did NOT cross the native boundary.
        this.db.run("UPDATE jobs SET state='review',reason='worker-lost' WHERE state='sending'")
        const worker = randomUUID()
        this.db.run('UPDATE control SET worker=?, pid=?, started=?, active=0, version=?', [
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
    this.db.run("UPDATE control SET worker='',pid=0 WHERE worker=? AND active=0", [worker])
  }
  // Volatile requests (including immediate MCP/fleet sends) must finish
  // before switching binaries. New durable CLI admissions never need this.
  enter(worker: string) {
    if (!this.db.run("UPDATE control SET active=active+1 WHERE worker=? AND pause=''", [worker]).changes) return
    return () => {
      this.db.run('UPDATE control SET active=active-1 WHERE worker=? AND active>0', [worker])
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
          this.db.run("UPDATE jobs SET state='review',reason='worker-lost' WHERE state='sending'")
          this.db.run('UPDATE control SET active=0')
        }
        this.db.run('UPDATE control SET pause=?', [id])
        return { id, previous: c.pause, oldWorker: c.worker }
      })
      .immediate()
  }
  freeze(id: string) {
    if (!this.db.run("UPDATE control SET pause='legacy' WHERE pause=?", [id]).changes)
      throw Error('lost maintenance ownership')
  }
  drained(id: string) {
    return !!this.db
      .query(
        `SELECT 1 FROM control WHERE pause=? AND active=0
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE body IS NOT NULL AND state='sending')`,
      )
      .get(id)
  }
  resume(id: string, previous = '') {
    if (!id || !this.db.run('UPDATE control SET pause=? WHERE pause=?', [previous, id]).changes)
      throw Error('lost maintenance ownership')
  }
  status(owner: string, requestId: string): Receipt {
    const row = this.db
      .query('SELECT state,reason,runtime,deliveryId FROM jobs WHERE owner=? AND requestId=?')
      .get(owner, requestId) as Receipt | null
    if (!row) return { requestId, state: 'not-accepted', reason: 'unknown-id' }
    return {
      requestId,
      state: row.state,
      reason: row.reason ?? undefined,
      runtime: row.runtime ?? undefined,
      deliveryId: row.deliveryId ?? undefined,
    }
  }
  admit(owner: string, requestId: string, payload: Payload): Receipt {
    const body = JSON.stringify(payload)
    const digest = createHash('sha256').update(body).digest('hex')
    return this.db
      .transaction((): Receipt => {
        const prior = this.db.query('SELECT owner,digest FROM jobs WHERE requestId=?').get(requestId) as {
          owner: string
          digest: string
        } | null
        if (prior) {
          if (prior.owner !== owner || prior.digest !== digest) return { requestId, state: 'conflict' }
          return this.status(owner, requestId)
        }
        if (this.control().pause === 'legacy') throw Error('submissions frozen for legacy recovery')
        this.db.run("INSERT INTO jobs(requestId,owner,target,digest,body,created,state) VALUES(?,?,?,?,?,?,'queued')", [
          requestId,
          owner,
          payload.input.personality,
          digest,
          body,
          Date.now(),
        ])
        return { requestId, state: 'queued' }
      })
      .immediate()
  }
  depth(target: string) {
    return (
      this.db.query('SELECT count(*) AS n FROM jobs WHERE target=? AND body IS NOT NULL').get(target) as { n: number }
    ).n
  }
  heads() {
    return this.db
      .query(
        `SELECT requestId,target,created,body,held,runtime,holdToken FROM jobs WHERE body IS NOT NULL AND state='queued'
      AND seq IN (SELECT min(seq) FROM jobs WHERE body IS NOT NULL GROUP BY target) ORDER BY seq`,
      )
      .all() as Job[]
  }
  claim(worker: string, id: string) {
    return !!this.db.run(
      `UPDATE jobs SET state='sending' WHERE requestId=? AND state='queued'
      AND EXISTS(SELECT 1 FROM control WHERE worker=? AND pause='')
      AND NOT EXISTS(SELECT 1 FROM jobs old WHERE old.target=jobs.target AND old.body IS NOT NULL AND old.seq<jobs.seq)`,
      [id, worker],
    ).changes
  }
  hold(worker: string, id: string, runtime: string, token: string) {
    if (
      !this.db.run(
        `UPDATE jobs SET state='queued',held=max(1,held),runtime=?,holdToken=?,reason='composer-occupied'
      WHERE requestId=? AND state='sending' AND EXISTS(SELECT 1 FROM control WHERE worker=?)`,
        [runtime, token, id, worker],
      ).changes
    )
      throw Error('stale submission claim')
  }
  warn(id: string) {
    return !!this.db.run("UPDATE jobs SET held=2 WHERE requestId=? AND state='queued' AND held=1", [id]).changes
  }
  finish(
    worker: string,
    id: string,
    state: 'review' | 'delivered',
    reason?: string,
    runtime?: string,
    deliveryId?: string,
  ) {
    if (
      !this.db.run(
        `UPDATE jobs SET state=?,reason=?,runtime=?,deliveryId=?,
      holdToken=NULL,body=CASE WHEN ?='delivered' THEN NULL ELSE body END
      WHERE requestId=? AND state='sending' AND EXISTS(SELECT 1 FROM control WHERE worker=?)`,
        [state, reason ?? null, runtime ?? null, deliveryId ?? null, state, id, worker],
      ).changes
    )
      throw Error('stale submission claim')
  }
  outstanding() {
    return this.db
      .query(
        'SELECT requestId,target,runtime,deliveryId,created,reason,state FROM jobs WHERE body IS NOT NULL ORDER BY seq',
      )
      .all()
  }
  pendingProofs() {
    return this.db
      .query(
        `SELECT requestId,deliveryId,target,runtime FROM jobs
      WHERE body IS NOT NULL AND state='review' AND reason='native-pending' AND deliveryId IS NOT NULL`,
      )
      .all() as { requestId: string; deliveryId: string; target: string; runtime: string }[]
  }
  resolve(id: string, state: 'delivered' | 'cancelled', proof?: string) {
    return !!this.db.run(
      `UPDATE jobs SET state=?,body=NULL,reason=? WHERE requestId=? AND state='review'
      AND (? IS NULL OR (deliveryId=? AND reason='native-pending'))`,
      [state, proof ? null : 'operator', id, proof ?? null, proof ?? null],
    ).changes
  }
}
