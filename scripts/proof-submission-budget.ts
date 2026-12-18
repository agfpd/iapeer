// IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission-budget.ts
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { SubmissionStore } from '../src/daemon/submissionStore.ts'

assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
const dir = mkdtempSync('/tmp/submission-limit-')
try {
  const tag = 'fffab83056be13ea7cc114b87cf9a1ee69516cb4'
  const archive = spawnSync('git', ['archive', tag, 'src'], { maxBuffer: 100 * 1024 ** 2 })
  assert.equal(archive.status, 0)
  assert.equal(spawnSync('tar', ['xf', '-'], { cwd: dir, input: archive.stdout }).status, 0)
  symlinkSync(join(import.meta.dir, '../node_modules'), join(dir, 'node_modules'))
  const Old = (await import(join(dir, 'src/daemon/submissionStore.ts'))).SubmissionStore
  const old = new Old(dir)
  const owner = 'telegram-bridge'
  const payload = {
    caller: { personality: 'bridge', runtime: 'telegram' },
    cwd: '/peer',
    senderCwd: '/sender',
    input: { personality: 'one', message: 'test' },
  }
  const original = randomUUID()
  old.admit(owner, original, payload)
  assert.throws(() => new SubmissionStore(dir), /offline/)
  assert.throws(() => new SubmissionStore(dir, { upgrade: true }), /drain/)
  const w = old.register('0.4.183')
  assert(old.claim(w, original))
  old.finish(w, original, 'delivered', undefined, 'codex', 'v1')
  old.unregister(w)
  const migrated = new SubmissionStore(dir, { upgrade: true })
  assert.equal(migrated.status(owner, original).deliveryId, 'v1')
  assert.throws(() => old.admit(owner, randomUUID(), payload))
  assert.throws(() => new Old(dir))
  old.close()
  const storeId = migrated.storeId
  migrated.close()
  console.log('PASS .183: refused busy migration, retained terminal, fenced old connection + new old binary')

  const rid = 'v2:1:' + randomUUID()
  const script = `
    import { SubmissionStore } from './src/daemon/submissionStore.ts'
    import { writeFileSync } from 'node:fs'
    const db = new SubmissionStore(${JSON.stringify(dir)})
    db.admit('${owner}', '${rid}', ${JSON.stringify(payload)}, () => {
      writeFileSync(db.stage, Buffer.alloc(20*1024**2))
      process.kill(process.pid, 'SIGKILL')
    })`
  const crash = spawnSync(process.execPath, ['-e', script], { stdio: 'inherit' })
  assert.equal(crash.signal, 'SIGKILL')
  const root = join(dir, 'submission-v1')
  const footprint = () => readdirSync(root).reduce((n, f) => n + statSync(join(root, f)).size, 0)
  const afterKill = footprint()
  assert(afterKill <= 64 * 1024 ** 2 && afterKill >= 20 * 1024 ** 2)
  const db = new SubmissionStore(dir)
  assert.equal(db.storeId, storeId)
  assert.equal(db.maxAccepted(owner), 0)
  const worker = db.register('candidate')
  assert.equal(db.admit(owner, rid, payload).state, 'queued')
  assert(db.claim(worker, rid))
  db.finish(worker, rid, 'delivered')
  db.unregister(worker)
  db.close()
  const reopen = new SubmissionStore(dir)
  assert.equal(reopen.admit(owner, rid, payload).state, 'delivered')
  assert.equal(reopen.heads().length, 0)
  reopen.close()
  console.log('PASS SIGKILL during admission + retry + lost commit ACK', { afterKill, afterRestart: footprint() })

  if (process.argv.includes('--stress')) {
    const q = new SubmissionStore(dir)
    const live = q.register('flow')
    const waiting: string[] = []
    const flow = { ...payload, input: { personality: 'one', message: 'x'.repeat(16000) } }
    let peak = 0,
      peakPending = 0,
      refused = 0
    const first = 'v2:2:' + randomUUID()
    const settle = () => {
      const next = waiting.shift()!
      assert(next && q.claim(live, next))
      q.finish(live, next, 'delivered', undefined, 'codex', randomUUID())
      assert.equal(q.release(owner, next).state, 'delivered')
    }
    for (let i = 2; i <= 5001; i++) {
      const key = i === 2 ? first : 'v2:' + i + ':' + randomUUID()
      let result = q.admit(owner, key, flow)
      if (result.state === 'retryable') {
        refused++
        assert.equal(q.maxAccepted(owner), i - 1)
        while (waiting.length) settle()
        result = q.admit(owner, key, flow)
      }
      assert.equal(result.state, 'queued')
      waiting.push(key)
      peakPending = Math.max(peakPending, waiting.length)
      peak = Math.max(peak, footprint())
    }
    while (waiting.length) settle()
    assert(peak <= 12 * 1024 ** 2 && refused > 0)
    assert.equal(q.admit(owner, first, flow).state, 'expired')
    assert.equal(q.admit(owner, original, payload).state, 'expired')
    assert.equal(q.admit(owner, rid, payload).state, 'delivered')
    assert.equal(q.depth('one'), 0)
    q.unregister(live)
    q.close()
    console.log('PASS production page budget', { bytes: 80000000, peakCommitted: peak, peakPending, refused })
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
