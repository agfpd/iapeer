import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, appendFileSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSupervisorDaemon, killSession, sessionAlive } from '../supervisor/index.ts'
import { backfillHostReady, hostRunDir, hostSessionReady } from './ptyHost.ts'
import { getAdapter, launch } from './index.ts'
import { codexBootFailure } from './bootFailure.ts'

const routingError = (kind: 'failed' | 'timed out') =>
  `Error: account/read failed: account/read failed: workspace routing discovery ${kind} (code -32603)`

test('diagnoses only the terminal routing failure in current pane bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'iap-boot-log-'))
  const path = join(root, 'pane.log')
  try {
    writeFileSync(path, routingError('timed out') + '\r\n')
    const before = statSync(path)
    expect(codexBootFailure(path, before)).toBeUndefined()
    appendFileSync(path, 'new boot, no error\r\n')
    expect(codexBootFailure(path, before)).toBeUndefined()
    appendFileSync(path, '\x1b[?25h' + routingError('timed out') + '\r\n\x1b[0m')
    expect(codexBootFailure(path, before)).toBe('codex-workspace-routing-timeout')
    appendFileSync(path, 'later runtime output\r\n')
    expect(codexBootFailure(path, before)).toBeUndefined()
    renameSync(path, path + '.1')
    writeFileSync(path, 'x'.repeat(before.size) + '\n' + routingError('failed') + '\r\n')
    expect(codexBootFailure(path, before)).toBeUndefined()
    expect(codexBootFailure(path)).toBe('codex-workspace-routing-failed')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('real hosted Codex-style child exit reports routing failure without submitting input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iap-boot-routing-'))
  const env = { ...process.env, HOME: root, IAPEER_ROOT: root }
  const runDir = hostRunDir(env)
  const shim = join(root, 'codex-fixture')
  const identity = 'codex-routing'
  const payload = 'NEVER-SUBMIT-BOOT-PAYLOAD'
  writeFileSync(shim, `#!/bin/sh\nprintf '› Ask Codex to do anything\\r\\n'\nsleep 1\nprintf 'secret-not-for-logs\\r\\n${routingError('failed')}\\r\\n'\nexit 1\n`, { mode: 0o700 })
  try {
    const result = await launch({ identity, runtime: 'codex', personality: 'routing', cwd: root, intelligence: 'artificial', socketPath: join(root, 'unused.sock'), resume: false }, getAdapter('codex'), payload, {
      env, codexBin: shim, claudeBin: 'claude', sockDir: root, logDir: root, exitLogDir: root, bootDeadlineSecs: 30, readyGateSecs: 1,
    })
    expect(result.status).toBe('FAILED')
    expect(result.reason).toBe('never-became-ready (hosted: codex-workspace-routing-failed)')
    expect(readFileSync(join(root, 'exits.log'), 'utf8')).toContain('dead_status=1')
    const lifecycle = readFileSync(join(root, 'lifecycle.log'), 'utf8')
    expect(lifecycle).toContain('ev=hosted-boot-failed')
    expect(lifecycle).toContain('phase=host-not-live cause=codex-workspace-routing-failed')
    expect(lifecycle).not.toContain('secret-not-for-logs')
    expect(readFileSync(join(root, identity + '.log'), 'utf8')).not.toContain(payload)
    expect(hostSessionReady(identity, env)).toBe(false)
  } finally {
    killSession(runDir, identity, { reason: 'readiness-test-cleanup' })
    await Bun.sleep(200)
    rmSync(root, { recursive: true, force: true })
  }
}, 10000)

test('legacy migration proves THIS emulator; stale shared log cannot make a pre-main hang ready', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iap-ready-'))
  const env = { ...process.env, HOME: root, IAPEER_ROOT: root }
  const runDir = hostRunDir(env)
  const ids = ['codex-hung', 'codex-painted']
  const paneLog = join(root, 'old.log')
  writeFileSync(paneLog, '› stale ready from a previous hosting\r\n')
  try {
    for (const id of ids) {
      const r = await startSupervisorDaemon({ session: id, runtime: 'codex', runDir,
        serve: { argv: id.endsWith('hung') ? ['/bin/sleep', '600'] : ['/bin/sh', '-c', "printf '\r\n› ready\r\n'; exec sleep 600"], env: {}, cwd: root, paneLogPath: paneLog } })
      expect(r.state).toBe('started')
    }
    await Bun.sleep(100)
    expect(sessionAlive(runDir, ids[0]!)).toBe(true)
    expect(hostSessionReady(ids[0]!, env)).toBe(false)
    expect(await backfillHostReady(env)).toEqual(['codex-painted'])
    expect(hostSessionReady(ids[0]!, env)).toBe(false)
    expect(hostSessionReady(ids[1]!, env)).toBe(true)
    const pid = join(runDir, 'codex-painted.pid')
    const original = readFileSync(pid, 'utf8')
    writeFileSync(pid, String(process.pid)) // another live hosting token cannot inherit readiness
    expect(hostSessionReady(ids[1]!, env)).toBe(false)
    writeFileSync(pid, original)
  } finally {
    for (const id of ids) killSession(runDir, id, { reason: 'readiness-test-cleanup' })
    await Bun.sleep(300)
    rmSync(root, { recursive: true, force: true })
  }
}, 10000)

test('native bring-up timeout tears down the live supervisor, not just returns FAILED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iap-boot-timeout-'))
  const env = { ...process.env, HOME: root, IAPEER_ROOT: root }
  const runDir = hostRunDir(env)
  const shim = join(root, 'hang')
  writeFileSync(shim, '#!/bin/sh\nexec /bin/sleep 600\n', { mode: 0o700 })
  const identity = 'codex-timeout'
  try {
    const result = await launch({ identity, runtime: 'codex', personality: 'timeout', cwd: root, intelligence: 'artificial', socketPath: join(root, 'unused.sock'), resume: false }, getAdapter('codex'), 'MUST NOT BE ACKED', {
      env, codexBin: shim, claudeBin: 'claude', sockDir: root, logDir: root, bootDeadlineSecs: 1, readyGateSecs: 1,
    })
    expect(result.status).toBe('FAILED')
    expect(result.reason).toBe('never-became-ready (hosted: input surface readiness deadline)')
    await Bun.sleep(300)
    expect(sessionAlive(runDir, identity)).toBe(false)
    expect(hostSessionReady(identity, env)).toBe(false)
  } finally {
    killSession(runDir, identity, { reason: 'readiness-test-cleanup' })
    await Bun.sleep(200)
    rmSync(root, { recursive: true, force: true })
  }
}, 10000)
