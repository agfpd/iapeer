// Test-only subprocess adapter. Not included in the published package.
import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { acceptedCommand } from '../src/runtime/accepted.ts'
import { waitFor, type Driver, type Endpoint } from '../src/runtime/acceptedPeers.ts'
import { pidStartToken } from '../src/supervisor/paths.ts'
import { readPeersIndex } from '../src/registry/index.ts'
import { peerLogsDir } from '../src/storage/index.ts'

const env = process.env
assert.equal(env.IAPEER_TEST_SANDBOX, '1')
const home = env.HOME!
assert(/^\/(private\/)?tmp\/[^/]+/.test(realpathSync(home)))
assert.equal(env.IAPEER_ROOT, join(home, 'iap'))
assert.equal(env.IAPEER_BIN_DIR, join(home, 'bin'))
const bin = join(home, 'bin/telegram-runtime'),
  runner = join(home, 'bin/fixture-run')
const file = (p: Endpoint) => join(home, 'fixture-' + p.personality + '.pid')
const driver: Driver = {
  binding: (p) => p.cwd,
  pid(p) {
    if (!existsSync(file(p))) return 0
    const { pid, token } = JSON.parse(readFileSync(file(p), 'utf8'))
    if (!Number.isSafeInteger(pid) || pid < 2 || !token || token !== pidStartToken(pid)) return 0
    const ps = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
    if (ps.status !== 0) return 0
    assert(ps.stdout.includes(home) || ps.stdout.includes(realpathSync(home)), 'unexpected fixture process')
    return pid
  },
  stop(p) {
    const pid = driver.pid(p)
    if (pid) {
      process.kill(pid, 'SIGTERM')
      waitFor(() => !pidStartToken(pid), 'fixture did not quit')
    }
    rmSync(file(p), { force: true })
  },
  start(p) {
    assert(!driver.pid(p))
    mkdirSync(dirname(p.log), { recursive: true })
    const log = openSync(p.log, 'a')
    const use = existsSync(runner)
    const child = spawn(use ? runner : bin, use ? [bin] : ['run'], {
      env,
      cwd: p.cwd,
      detached: true,
      stdio: ['ignore', log, log],
    })
    closeSync(log)
    child.unref()
    const pid = child.pid!
    assert(pid)
    const token = pidStartToken(pid)
    assert(token)
    writeFileSync(file(p), JSON.stringify({ pid, token }))
    Bun.sleepSync(100)
    assert.equal(driver.pid(p), pid)
  },
}
const [verb, ...args] = process.argv.slice(2)
if (verb === 'fixture-start' || verb === 'fixture-stop') {
  for (const p of readPeersIndex({ env }).peers.filter((p) => p.runtimes.includes('telegram'))) {
    if (args.length && !args.includes(p.personality)) continue
    const peer = {
      personality: p.personality,
      cwd: p.cwd,
      log: join(peerLogsDir(p.personality, { env }), 'telegram-' + p.personality + '.log'),
    }
    if (verb === 'fixture-start') driver.start(peer)
    else driver.stop(peer)
  }
} else {
  assert.equal(verb, 'accepted-runtime')
  process.exitCode = acceptedCommand(args, env, (s) => process.stdout.write(s), {
    driver,
    archive: env.ACCEPTED_TG_ARCHIVE,
    signature: (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }),
    afterInstall: () => {
      if (env.FIXTURE_FAILURE === 'exit') process.kill(process.pid, 'SIGKILL')
      if (env.FIXTURE_FAILURE === 'throw') throw Error('injected post-install failure')
    },
  })
}
