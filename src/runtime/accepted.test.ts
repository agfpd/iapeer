import { test, expect } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { acceptedCommand } from './accepted.ts'
import { locked } from './acceptedLock.ts'
import { installRuntimePackage } from './deploy.ts'

test('accepted CLI: probe is inert, malformed requests have no fallback to latest', () => {
  const home = mkdtempSync('/tmp/accept-args-')
  const env = { IAPEER_ROOT: join(home, 'iap'), HOME: home, IAPEER_TEST_SANDBOX: '1' }
  const command = (...args: string[]) => {
    let value = ''
    const code = acceptedCommand(args, env, (s) => {
      value = s
    })
    return { code, ...JSON.parse(value) }
  }
  try {
    expect(command('--protocol')).toEqual({ code: 0, version: 1 })
    const id = randomUUID()
    for (const fields of [
      ['--action', 'commit', '--expected-version', '0.31.22'],
      ['--action', 'rollback', '--accepted', id],
      ['--expected-version', '0.31.22'],
      ['--expected-version', '0.31.22', '--from-version', '0.31.20', '--compatibility', 'telegram-submission-v2'],
      ['--action', 'unknown'],
    ])
      expect(command('telegram', '--accepted', id, ...fields)).toMatchObject({ code: 1, state: 'rejected' })
    expect(readdirSync(home)).toEqual([])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('both an active writer and a durable unresolved decision fence legacy self-install', () => {
  const home = mkdtempSync('/tmp/accept-lock-')
  const env = { IAPEER_ROOT: join(home, 'iap'), HOME: home, IAPEER_TEST_SANDBOX: '1' }
  try {
    let called = 0
    const install = () =>
      installRuntimePackage({
        runtime: 'telegram',
        env,
        force: true,
        runNpx: () => {
          called++
          return { ok: true }
        },
      })
    locked(env, (db) => {
      expect(install().state).toBe('failed')
      db.run('INSERT INTO current VALUES(1,?)', [JSON.stringify({ state: 'applying' })])
    })
    expect(install().state).toBe('failed')
    expect(called).toBe(0)
    locked(env, (db) => db.run('UPDATE current SET data=?', [JSON.stringify({ state: 'rolled-back' })]))
    expect(install().state).toBe('ran')
    expect(called).toBe(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
