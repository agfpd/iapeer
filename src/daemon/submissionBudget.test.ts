import { assertQueueInstallable } from './submissionSchema.ts'
import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { submissions } from './submissions.ts'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { SubmissionStore } from './submissionStore.ts'
import { planCopies, verifiedCopies } from '../transport/attachments.ts'

const owner = 'telegram-owner'
const id = (n: number) => `v2:${n}:${randomUUID()}`
const body = (personality: string, message = 'test') => ({
  caller: { runtime: 'telegram', personality: 'owner' },
  senderCwd: '/sender',
  cwd: '/peer',
  input: { personality, message },
})
function run(fn: (dir: string, db: SubmissionStore, bytes: () => number) => void) {
  const dir = mkdtempSync('/tmp/bounded-')
  const root = join(dir, 'submission-v1')
  const db = new SubmissionStore(dir, { pages: 128 })
  try {
    fn(dir, db, () => readdirSync(root).reduce((n, f) => n + statSync(join(root, f)).size, 0))
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test(
  'ordered admission, lost reply and release, repeated turnover with pinned disputes',
  () =>
    run((dir, db, bytes) => {
      const w = db.register('v2')
      const lost = id(1),
        disputed = id(2),
        first = id(3)
      expect(db.admit(owner, disputed, body('b')).state).toBe('blocked')
      db.admit(owner, lost, body('a'))
      expect(db.claim(w, lost)).toBe(true)
      db.finish(w, lost, 'delivered', undefined, 'codex', 'proof')
      db.admit(owner, disputed, body('b'))
      expect(db.claim(w, disputed)).toBe(true)
      db.finish(w, disputed, 'review', 'native-pending', 'codex', 'pending')
      db.release(owner, disputed)
      db.admit(owner, first, 'invalid-target')
      expect(db.status(owner, first).reason).toBe('invalid-target')
      db.release(owner, first)
      const pinned = db.admitLocal('web-one', body('b')).requestId
      expect(db.admit(owner, randomUUID(), body('b')).state).toBe('expired')
      const message = 'x'.repeat(12000)
      let peak = 0
      let forgotten = ''
      for (let i = 4; i <= 1500; i++) {
        const internal = i % 2 === 0
        const result = internal
          ? db.admitLocal('web-one', body('c', message))
          : db.admit(owner, id(db.maxAccepted(owner) + 1), body('c', message))
        expect(result.state).toBe('queued')
        const rid = result.requestId
        if (!internal && !forgotten) forgotten = rid
        expect(db.claim(w, rid)).toBe(true)
        db.finish(w, rid, 'delivered', undefined, 'codex', randomUUID())
        if (!internal) db.release(owner, rid)
        peak = Math.max(peak, bytes())
      }
      expect(peak).toBeLessThanOrEqual(128 * 4096)
      const other = new SubmissionStore(dir, { pages: 128 })
      try {
        expect(other.storeId).toBe(db.storeId)
        expect(other.admit(owner, first, body('b')).state).toBe('expired')
        expect(other.admit(owner, forgotten, body('c', message)).state).toBe('expired')
        expect(other.release(owner, first).state).toBe('expired')
        expect(other.admit(owner, lost, body('a'))).toMatchObject({ state: 'delivered', deliveryId: 'proof' })
        expect(other.admit(owner, lost, body('changed')).state).toBe('conflict')
        expect(other.release('another', lost).reason).toBe('unknown-id')
        expect(other.status(owner, disputed).state).toBe('review')
        expect(other.status('web-one', pinned).state).toBe('queued')
        expect(other.heads().map((r) => r.requestId)).toEqual([pinned])
        expect(other.resolve(disputed, 'cancelled')).toBe(true)
        expect(other.heads().map((r) => r.requestId)).toEqual([pinned])
        console.log({
          payloadBytes: message.length * 1497,
          peakCommittedBytes: peak,
          maxAccepted: other.maxAccepted(owner),
        })
      } finally {
        other.close()
      }
    }),
  30000,
)

test('capacity refuses before publication; all admitted work can hold, review, settle and release', () =>
  run((_, db) => {
    const w = db.register('v2')
    const ids: string[] = []
    let attempts = 0
    for (;;) {
      const rid = id(ids.length + 1)
      const result = db.admit(owner, rid, body('one', 'x'.repeat(16000)), () => {
        attempts++
      })
      if (result.state === 'retryable') {
        expect(result.reason).toBe('capacity')
        expect(db.status(owner, rid).reason).toBe('unknown-id')
        expect(attempts).toBe(ids.length)
        expect(ids.length).toBeGreaterThan(1)
        expect(db.maxAccepted(owner)).toBe(ids.length)
        expect(db.admitLocal('web-one', body('one', 'x'.repeat(16000))).state).toBe('retryable')
        for (const i of ids) {
          expect(db.claim(w, i)).toBe(true)
          expect(db.retryBeforeInput(w, i)).toBe(true)
          expect(db.claim(w, i)).toBe(true)
          db.hold(w, i, 'codex', 't'.repeat(128))
          expect(db.claim(w, i)).toBe(true)
          db.finish(w, i, 'review', 'native-pending', 'codex', randomUUID())
          expect(db.resolve(i, 'cancelled')).toBe(true)
          expect(db.release(owner, i).state).toBe('cancelled')
        }
        expect(db.admit(owner, rid, body('one')).state).toBe('queued')
        break
      }
      expect(result.state).toBe('queued')
      ids.push(rid)
    }
  }))

test('publication rollback leaves the same N retryable, verified dequeue never recopies', () =>
  run((dir, db) => {
    const rid = id(1)
    const env = { HOME: dir, IAPEER_ROOT: dir, IAPEER_TEST_SANDBOX: '1' }
    const file = join(dir, 'file')
    writeFileSync(file, 'original')
    const copies = planCopies([file], 'one', env, 8)
    expect(() => planCopies([file], 'one', env, 7)).toThrow()
    writeFileSync(file, 'modified')
    expect(() => db.admit(owner, rid, body('one'), () => copies.publish(db.stage))).toThrow()
    expect(db.maxAccepted(owner)).toBe(0)
    expect(existsSync(db.stage)).toBe(false)
    writeFileSync(file, 'original')
    db.admit(owner, rid, body('one'), () => copies.publish(db.stage))
    expect(verifiedCopies(copies.paths, 'one', env).ok).toBe(true)
    writeFileSync(copies.paths[0]!, 'damaged')
    expect(verifiedCopies(copies.paths, 'one', env).ok).toBe(false)
    expect(
      db.admit(owner, rid, body('one'), () => {
        throw Error('published again')
      }).state,
    ).toBe('queued')
  }))

test('v1 names are read-only even to stale clients', () =>
  run((dir) => {
    const sql = new Database(join(dir, 'submission-v1/queue.sqlite'))
    try {
      expect(() => sql.exec("INSERT OR IGNORE INTO control VALUES(1,'',0,'','',0,'')")).toThrow()
      expect(() => sql.exec("UPDATE jobs SET state='sending'")).toThrow()
    } finally {
      sql.close()
    }
  }))

test('SQLite FULL during admission rolls back counter and body; worker can retry after space returns', () =>
  run((_, db) => {
    // Fault injection: restrict the real pager below the admission budget.
    const pager = (db as unknown as { db: Database }).db
    const rid = id(1)
    const payload = body('one', 'x'.repeat(16000))
    pager.exec('PRAGMA max_page_count=9')
    expect(db.admit(owner, rid, payload).state).toBe('retryable')
    expect(db.maxAccepted(owner)).toBe(0)
    expect(db.heads()).toHaveLength(0)
    pager.exec('PRAGMA max_page_count=128')
    expect(db.admit(owner, rid, payload).state).toBe('queued')
    expect(db.maxAccepted(owner)).toBe(1)
  }))

test('shutdown joins a live supervision lease before unregistering the worker', async () => {
  const home = mkdtempSync('/tmp/submission-drain-')
  const env = { HOME: home, IAPEER_ROOT: join(home, 'iap'), IAPEER_TEST_SANDBOX: '1' }
  const cfg = loadLifecycleConfig(env)
  const make = () =>
    submissions(
      cfg,
      env,
      { env },
      () => {},
      async () => {},
    )
  try {
    const fifo = make()
    const close = fifo.start()
    const leave = fifo.queue.enter!()!
    let closed = false
    const pending = close().then(() => {
      closed = true
    })
    await Bun.sleep(10)
    expect(closed).toBe(false)
    expect(fifo.queue.enter!()).toBeUndefined()
    leave()
    await pending
    await make().start()()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('installer preflight is inert on a new host; explicit migration never invents an empty DB', () => {
  const dir = mkdtempSync('/tmp/submission-install-')
  try {
    assertQueueInstallable(dir)
    expect(readdirSync(dir)).toEqual([])
    expect(() => new SubmissionStore(dir, { upgrade: true })).toThrow()
    expect(readdirSync(dir)).toEqual([])
    const fresh = new SubmissionStore(dir)
    fresh.close()
    assertQueueInstallable(dir)
    const file = join(dir, 'submission-v1/queue.sqlite')
    rmSync(file)
    expect(() => assertQueueInstallable(dir)).toThrow()
    expect(() => new SubmissionStore(dir, { upgrade: true })).toThrow()
    expect(existsSync(file)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
