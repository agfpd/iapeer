import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { loadLifecycleConfig } from '../lifecycle/index.ts'
import { supportsQueue, withQueueHandoff } from '../update/handoff.ts'
import { SubmissionStore } from './submissionStore.ts'

const body = (message: string, personality = 'one') => ({
  caller: { runtime: 'telegram', personality: 'owner' },
  senderCwd: '/owner',
  cwd: '/peer',
  input: { personality, message },
})
const owner = 'telegram-owner'
const a = 'v2:1:' + randomUUID(),
  b = 'v2:2:' + randomUUID(),
  c = 'v2:3:' + randomUUID()
async function fixture(fn: (db: SubmissionStore, env: NodeJS.ProcessEnv, dir: string) => Promise<void>) {
  const home = mkdtempSync('/tmp/submissions-')
  const env = { HOME: home, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: join(home, 'iap') }
  const dir = loadLifecycleConfig(env).stateDir
  const db = new SubmissionStore(dir)
  try {
    await fn(db, env, dir)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

test('one immutable acceptance and owner-scoped terminal tombstone, no retained message', () =>
  fixture(async (db, env, dir) => {
    const id = a
    const secret = 'PRIVATE-SUBMISSION-' + randomUUID()
    const first = db.register('0.4.183')
    expect(db.admit(owner, id, body(secret)).state).toBe('queued')
    expect(db.admit(owner, id, body(secret)).state).toBe('queued')
    expect(db.admit(owner, id, body('changed')).state).toBe('conflict')
    expect(db.admit('telegram-other', id, body(secret)).state).toBe('conflict')
    expect(db.status('telegram-other', id).state).toBe('not-accepted')
    expect(db.heads()).toHaveLength(1)
    expect(db.claim(first, id)).toBe(true)
    expect(db.resolve(id, 'cancelled')).toBe(false)
    db.finish(first, id, 'delivered', undefined, 'codex', 'proof')
    db.unregister(first)
    const reopened = new SubmissionStore(dir)
    try {
      expect(reopened.admit(owner, id, body(secret))).toMatchObject({ state: 'delivered', deliveryId: 'proof' })
      expect(reopened.depth('one')).toBe(0)
      expect(readFileSync(join(dir, 'submission-v1/queue.sqlite')).includes(secret)).toBe(false)
    } finally {
      reopened.close()
    }
  }))

test('unknown claim becomes review, no blind replay, other lane independent, release once', () =>
  fixture(async (db) => {
    const first = db.register('0.4.183')
    for (const id of [a, b, c]) db.admit(owner, id, body(id, id === c ? 'two' : 'one'))
    expect(db.claim(first, b)).toBe(false)
    expect(db.claim(first, a)).toBe(true)
    db.unregister(first)
    const second = db.register('0.4.184')
    expect(db.status(owner, a)).toMatchObject({ state: 'review', reason: 'worker-lost' })
    expect(db.claim(second, a)).toBe(false)
    expect(db.claim(second, b)).toBe(true)
    expect(db.claim(first, c)).toBe(false)
    expect(db.claim(second, c)).toBe(true)
    db.finish(second, c, 'review', 'native-pending', 'codex', 'uuid')
    expect(db.resolve(c, 'delivered', 'wrong')).toBe(false)
    expect(db.resolve(c, 'delivered', 'uuid')).toBe(true)
    expect(db.resolve(a, 'cancelled')).toBe(true)
    expect(db.resolve(a, 'delivered')).toBe(false)
    expect(db.claim(second, b)).toBe(false)
  }))

test('update barrier owns entire route and paste; admissions during swap stay ordered, stale worker fenced', () =>
  fixture(async (db, env) => {
    const old = db.register('0.4.183')
    const leave = db.enter(old)!
    db.admit(owner, a, body('A'))
    expect(db.claim(old, a)).toBe(true)
    let swapped = false
    let next = ''
    const transition = withQueueHandoff(env, async (mark) => {
      mark('0.4.184')
      swapped = true
      db.unregister(old)
      db.admit(owner, c, body('C'))
      next = db.register('0.4.184')
      expect(db.claim(next, b)).toBe(false)
    })
    expect(db.ready()).toBe(false)
    expect(db.enter(old)).toBeUndefined()
    expect(db.admit(owner, b, body('B')).state).toBe('queued')
    expect(() => db.pause()).toThrow()
    leave()
    await Bun.sleep(130)
    expect(swapped).toBe(false)
    db.finish(old, a, 'delivered')
    await transition
    expect(swapped).toBe(true)
    expect(db.ready()).toBe(true)
    expect(db.claim(old, b)).toBe(false)
    expect(db.claim(next, c)).toBe(false)
    expect(db.claim(next, b)).toBe(true)
  }))

test('timeout aborts before mutation, failed replacement stays fenced; legacy override freezes new admissions', () =>
  fixture(async (db, env) => {
    expect(supportsQueue('0.4.182')).toBe(false)
    expect(supportsQueue('0.4.183')).toBe(false)
    expect(supportsQueue('0.4.184')).toBe(true)
    const old = db.register('0.4.183')
    const leave = db.enter(old)!
    let swaps = 0
    await expect(
      withQueueHandoff(
        env,
        async () => {
          swaps++
        },
        { timeout: 0 },
      ),
    ).rejects.toThrow('did not drain')
    expect(swaps).toBe(0)
    expect(db.ready()).toBe(true)
    leave()
    await expect(
      withQueueHandoff(env, async (mark) => {
        mark()
        db.unregister(old)
        db.register('bad')
        throw Error('bad health')
      }),
    ).rejects.toThrow('bad health')
    expect(db.ready()).toBe(false)
    expect(db.admit(owner, a, body('A')).state).toBe('queued')
    const id = db.control().pause
    db.freeze(id)
    expect(() => db.admit(owner, b, body('B'))).toThrow()
    expect(db.status(owner, a).state).toBe('queued')
    expect(() => db.resumeVerified('other')).toThrow()
    db.resumeVerified('bad')
    expect(db.ready()).toBe(true)
  }))

test('legacy review releases only scheduling; holds, claims, pins and retry budget survive restart', () =>
  fixture(async (db, env, dir) => {
    const w = db.register('0.4.187')
    db.admit(owner, a, body('uncertain'))
    expect(db.claim(w, a)).toBe(true)
    db.finish(w, a, 'review', 'native-unconfirmed', 'claude')
    expect(db.depth('one')).toBe(0)
    db.admit(owner, b, body('draft'))
    db.admit(owner, c, body('last'))
    expect(db.claim(w, b)).toBe(true)
    expect(db.claim(w, c)).toBe(false)
    db.hold(w, b, 'codex', 'original')
    expect(db.claim(w, b)).toBe(true)
    expect(db.retryBeforeInput(w, b)).toBe(true)
    db.unregister(w)
    const next = new SubmissionStore(dir)
    try {
      const worker = next.register('candidate')
      expect(next.depth('one')).toBe(2)
      expect(next.heads()).toMatchObject([{ requestId: b, held: 1, runtime: 'codex', holdToken: 'original' }])
      expect(next.claim(worker, c)).toBe(false)
      expect(next.claim(worker, b)).toBe(true)
      expect(next.retryBeforeInput(worker, b)).toBe(false)
      next.finish(worker, b, 'review', 'refused-before-input')
      expect(next.admit(owner, b, body('draft')).state).toBe('review')
      expect(next.claim(worker, c)).toBe(true)
      next.finish(worker, c, 'delivered')
      expect(next.release(owner, a).state).toBe('review')
      expect(next.outstanding().map((r: any) => r.requestId)).toEqual([a, b])
      expect(next.maxAccepted(owner)).toBe(3)
    } finally {
      next.close()
    }
  }))
