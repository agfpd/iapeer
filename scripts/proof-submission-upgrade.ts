// IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission-upgrade.ts /path/to/rc.tgz
// The .183 updater refuses real npm install under the mandatory sandbox.
// Use its documented runInstall seam with the actual extracted installer.
// Never simulate an operator terminal or modify either live journal.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { SubmissionStore } from '../src/daemon/submissionStore.ts'

assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
const archive = resolve(process.argv[2]!)
const dir = mkdtempSync('/tmp/core-transition-')
const path = (rel: string) => join(dir, rel)
const bin = path('bin/iapeer')
const sock = path('daemon.sock')
const state = path('iap/state/lifecycle')
const port = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
const env = {
  IAPEER_TEST_SANDBOX: '1',
  HOME: dir,
  IAPEER_ROOT: path('iap'),
  IAPEER_BIN_DIR: path('bin'),
  IAPEER_SOCK_DIR: path('s'),
  IAPEER_DAEMON_SOCKET: sock,
  IAPEER_PORT: String(port.port),
  IAPEER_LAUNCHAGENTS_DIR: path('agents'),
  PATH: path('bin') + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
}
port.stop()
const cli = (exe: string, args: string[], ok = true, bridge = false) => {
  const result = spawnSync(exe, args, {
    env: bridge ? { ...env, PEER_IDENTITY: 'telegram-source' } : env,
    cwd: bridge ? path('source') : dir,
    encoding: 'utf8',
    timeout: 30000,
  })
  assert.equal(result.status, ok ? 0 : 1, JSON.stringify({ args, ...result }))
  return (ok ? result.stdout : result.stderr).trim()
}
const next = (args: string[], ok = true) => cli('bash', [path('package/bin/iapeer'), ...args], ok)
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
let daemon: ReturnType<typeof Bun.spawn> | undefined
async function check(version: string) {
  const res = await fetch('http://localhost/fleet/v1/snapshot', { unix: sock, signal: AbortSignal.timeout(2000) })
  assert.equal(((await res.json()) as any).version, version)
  const probe = JSON.parse(cli(bin, ['submission', '--protocol'], true, true))
  assert.equal(probe.version, version === '0.4.183' ? 1 : 2)
  assert(probe.ready)
  return probe
}
async function start(version: string) {
  writeFileSync(path('daemon.log'), '')
  daemon = Bun.spawn([bin, 'daemon'], { cwd: dir, env, stdout: 'ignore', stderr: Bun.file(path('daemon.log')) })
  for (let i = 0; i < 120; i++) {
    if (daemon.exitCode !== null) break
    if ((await Bun.file(path('daemon.log')).text()).includes('daemon READY')) return check(version)
    await Bun.sleep(50)
  }
  throw Error(await Bun.file(path('daemon.log')).text())
}
async function stop(signal: 'SIGTERM' | 'SIGKILL') {
  const child = daemon!
  child.kill(signal)
  await child.exited
  if (signal === 'SIGTERM') assert.equal(child.exitCode, 0)
  daemon = undefined
}
try {
  for (const sub of ['old', 'bin', 'agents', 'source/.iapeer', 's', 'iap']) mkdirSync(path(sub), { recursive: true })
  const old = spawnSync('git', ['archive', 'fffab83056be13ea7cc114b87cf9a1ee69516cb4', 'src', 'package.json'], {
    maxBuffer: 64 * 1024 ** 2,
  })
  assert.equal(old.status, 0)
  assert.equal(spawnSync('tar', ['xf', '-', '-C', path('old')], { input: old.stdout }).status, 0)
  cli('tar', ['xzf', archive])
  for (const sub of ['old', 'package']) symlinkSync(resolve('node_modules'), path(sub + '/node_modules'))
  const owner = {
    personality: 'source',
    cwd: path('source'),
    intelligence: 'natural',
    runtime: 'telegram',
    default_runtime: 'telegram',
    runtimes: ['telegram'],
  }
  writeFileSync(path('source/.iapeer/peer-profile.json'), JSON.stringify(owner))
  writeFileSync(path('iap/peers-profiles.json'), JSON.stringify({ version: 2, peers: [owner] }))
  writeFileSync(path('bin/npm'), '#!/bin/sh\n[ "$1" = view ] || exit 1\necho 0.4.184\n', { mode: 0o700 })
  cli(process.execPath, ['build', '--compile', path('old/src/cli/index.ts'), '--outfile', bin])
  cli('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', bin])
  assert.equal(cli(bin, ['version']), '0.4.183')
  assert.equal(next(['version']), '0.4.184')
  const { SubmissionStore: Old } = await import(path('old/src/daemon/submissionStore.ts'))
  const { updateIapeer } = await import(path('old/src/update/index.ts'))
  const legacy = new Old(state)
  const id = randomUUID()
  const job = {
    caller: { personality: 'source', runtime: 'telegram' },
    senderCwd: path('source'),
    cwd: path('one'),
    input: { personality: 'one', message: 'test' },
  }
  const token = legacy.register('0.4.183')
  legacy.admit('telegram-source', id, job)
  assert(legacy.claim(token, id))
  legacy.finish(token, id, 'delivered', undefined, 'codex', 'old-proof')
  legacy.unregister(token)
  const before = hash(bin)
  await start('0.4.183')
  const pid = daemon!.pid
  async function ordinary() {
    let called = false
    const result = await updateIapeer({
      env,
      runInstall: (version: string) => {
        assert.equal(version, '0.4.184')
        assert(legacy.control().pause)
        assert.match(next(['install'], false), /offline operator upgrade/)
        called = true
        return false
      },
      restartDaemon: () => {
        throw Error('restart forbidden')
      },
    })
    assert(called)
    assert.equal(result.status, 'failed')
    assert.equal(result.from, '0.4.183')
    assert.equal(legacy.control().pause, '')
    assert.equal(hash(bin), before)
    assert.equal(await Bun.file(bin + '.prev').exists(), false)
    assert.equal(await Bun.file(path('agents/com.agfpd.iapeer.plist')).exists(), false)
    assert.equal(legacy.status('telegram-source', id).deliveryId, 'old-proof')
  }
  // Also exercise the unmodified compiled CLI. Its own mandatory sandbox
  // refusal is a negative control, not evidence of the downloaded gate.
  assert.match(cli(bin, ['update'], false), /refusing a real install under IAPEER_TEST_SANDBOX/)
  assert.equal(legacy.control().pause, '')
  await ordinary()
  assert.equal(legacy.control().pid, pid)
  await check('0.4.183')
  assert.equal(JSON.parse(cli(bin, ['submission', id], true, true)).deliveryId, 'old-proof')
  assert.match(next(['resolve-submission', '--upgrade-v2'], false), /local operator terminal/)
  console.log('PASS .183 live update refused before swap; pause restored, same worker, socket and old receipt', pid)
  await stop('SIGKILL')
  assert.equal(legacy.control().pid, pid)
  assert.throws(() => new SubmissionStore(state, { upgrade: true }), /drain/)
  await ordinary()
  await start('0.4.183')
  await stop('SIGTERM')
  assert.equal(legacy.control().worker, '')
  legacy.close()
  console.log('PASS no launchd, stale worker refused; ordinary .183 start and TERM recovered it')
  // Schema fixture only. Positive CLI authorization remains a real human step.
  const migrated = new SubmissionStore(state, { upgrade: true })
  const storeId = migrated.storeId
  migrated.close()
  assert.throws(() => new Old(state))
  assert.match(next(['install']), /installed iapeer/)
  assert.equal(hash(bin + '.prev'), before)
  cli('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', bin])
  cli('/usr/bin/codesign', ['--verify', '--deep', '--strict', bin])
  assert.equal(cli(bin, ['version']), '0.4.184')
  assert.equal(JSON.parse(cli(bin, ['submission', '--protocol', '--binary-only'])).version, 2)
  const probe = await start('0.4.184')
  assert.equal(probe.storeId, storeId)
  assert.equal(probe.maxAccepted, 0)
  assert.equal(JSON.parse(cli(bin, ['submission', id], true, true)).deliveryId, 'old-proof')
  assert.match(cli(bin, ['rollback'], false), /previous binary lacks submission v2/)
  await check('0.4.184')
  await stop('SIGTERM')
  console.log(
    'PASS staged .184 installer after offline schema fixture, manual daemon, owner probe, .183 rollback fenced',
  )
} finally {
  if (daemon) await stop('SIGKILL')
  rmSync(dir, { recursive: true, force: true })
}
