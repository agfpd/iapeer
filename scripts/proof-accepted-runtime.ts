import { waitFor } from '../src/runtime/acceptedPeers.ts'
// IAPEER_TEST_SANDBOX=1 bun scripts/proof-accepted-runtime.ts
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { Database } from 'bun:sqlite'
import { dirname, join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
const home = mkdtempSync('/tmp/accepted-proof-')
const f = (name: string) => join(home, name)
const env = {
  HOME: home,
  PATH: dirname(process.execPath) + ':/usr/bin:/bin',
  IAPEER_ROOT: f('iap'),
  IAPEER_BIN_DIR: f('bin'),
  IAPEER_TEST_SANDBOX: '1',
  ACCEPTED_TG_ARCHIVE: f('package.tgz'),
}
const put = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
const fixture = resolve('scripts/accepted-runtime-fixture.ts')
const cli = (args: string[], extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [fixture, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 })
const tool = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { env, cwd: home, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}
const binary = f('bin/telegram-runtime')
const stamp = f('iap/runtimes/telegram/runtime.json')
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const store = randomUUID()
const data = f('iap/state/telegram/test/submissions/queue.sqlite')
function sql(file: string, s: string) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file, { create: true })
  try {
    db.exec(s)
  } finally {
    db.close()
  }
}
const previous = '0.31.21',
  next = '0.31.22',
  compatibility = 'telegram-submission-v2'
const packageMeta = {
  name: '@agfpd/telegram-runtime',
  version: next,
  iapeerCompatibility: compatibility,
  bin: { 'telegram-runtime': 'bin/telegram-runtime' },
}
function pack(meta: unknown) {
  put(f('package/package.json'), JSON.stringify(meta))
  tool('tar', ['czf', 'package.tgz', 'package'])
  return 'sha512-' + createHash('sha512').update(readFileSync(env.ACCEPTED_TG_ARCHIVE)).digest('base64')
}
const installation = (version: string) =>
  JSON.stringify({ runtime: 'telegram', version, selfConfig: { command: binary, args: ['self-config'] } })
const sample = (version: string) =>
  `import {appendFileSync} from 'node:fs';appendFileSync(process.env.HOME+'/iap/logs/test/telegram-test.log','RUN ${version} '+process.pid+'\\n');setInterval(()=>{},1000);globalThis.pad="${'p'.repeat(200000)}"`
let seq = 0
try {
  mkdirSync(f('bin'))
  put(f('old.ts'), sample(previous))
  tool(process.execPath, ['build', '--compile', 'old.ts', '--outfile', binary])
  tool('codesign', ['--force', '--sign', '-', '--timestamp=none', binary])
  put(stamp, installation(previous))
  const before = sha(binary)
  const manifest = sha(stamp)
  put(
    f('package/src/cli.ts'),
    `
    import {mkdirSync,writeFileSync} from 'node:fs'
    const home=process.env.HOME
    const dir=home+'/iap/runtimes/telegram'
    mkdirSync(dir,{recursive:true})
    mkdirSync(home+'/bin',{recursive:true})
    const bin=home+'/bin/telegram-runtime'
    writeFileSync(home+'/next.ts',${JSON.stringify(sample(next))})
    for(const cmd of [[process.execPath,'build','--compile',home+'/next.ts','--outfile',bin],['/usr/bin/codesign','--force','--sign','-','--timestamp=none',bin]])
      if(Bun.spawnSync(cmd).exitCode!==0)throw Error('build failed')
    writeFileSync(dir+'/runtime.json',JSON.stringify({runtime:'telegram',version:'0.31.22',selfConfig:{command:bin,args:['self-config']}}))
  `,
  )
  const peers = ['test', 'inactive'].map((personality) => ({
    personality,
    cwd: f(personality),
    runtime: 'telegram',
    runtimes: ['telegram'],
    intelligence: 'natural',
  }))
  put(f('iap/peers-profiles.json'), JSON.stringify({ version: 2, peers }))
  for (const p of peers) {
    mkdirSync(p.cwd)
    sql(
      f('iap/state/telegram/' + p.personality + '/submissions/queue.sqlite'),
      `PRAGMA user_version=2;CREATE TABLE control(store,blocked);INSERT INTO control VALUES('${store}',NULL);CREATE TABLE user_data(value)`,
    )
  }
  sql(
    f('iap/state/lifecycle/submission-v1/queue.sqlite'),
    `PRAGMA user_version=2;CREATE TABLE ledger(storeId);INSERT INTO ledger VALUES('${store}')`,
  )
  let integrity = pack(packageMeta)
  const run = (operation: string, action = 'apply', failure = '') => {
    const args = ['accepted-runtime', 'telegram', '--accepted', operation, '--action', action]
    if (action === 'apply')
      args.push(
        '--expected-version',
        next,
        '--from-version',
        previous,
        '--integrity',
        integrity,
        '--from-sha256',
        before,
        '--compatibility',
        compatibility,
      )
    const result = cli(args, { FIXTURE_FAILURE: failure })
    if (failure === 'exit') {
      assert.equal(result.signal, 'SIGKILL', result.stderr + result.stdout)
      return
    }
    assert(result.stdout.trim(), result.stderr)
    const row = JSON.parse(result.stdout)
    console.log(
      ++seq,
      action,
      result.status,
      row.state,
      row.detail ?? '',
      row.peers?.map((p: any) => p.pid),
    )
    return row
  }
  const start = cli(['fixture-start', 'test'])
  assert.equal(start.status, 0, start.stderr)
  const pid = () => JSON.parse(readFileSync(f('fixture-test.pid'), 'utf8')).pid
  const original = pid()
  function restored() {
    assert.equal(sha(binary), before)
    assert.equal(sha(stamp), manifest)
    process.kill(pid(), 0)
    waitFor(
      () => readFileSync(f('iap/logs/test/telegram-test.log'), 'utf8').includes('RUN ' + previous + ' ' + pid()),
      'no runtime output',
    )
  }
  integrity = 'sha512-' + Buffer.alloc(64).toString('base64')
  assert.equal(run(randomUUID()).state, 'rejected')
  integrity = pack({ ...packageMeta, version: '0.31.23' })
  assert.equal(run(randomUUID()).state, 'rejected')
  integrity = pack({ ...packageMeta, iapeerCompatibility: 'migration' })
  assert.equal(run(randomUUID()).state, 'rejected')
  integrity = pack(packageMeta)
  sql(data, 'PRAGMA user_version=1')
  assert.equal(run(randomUUID()).state, 'rejected')
  sql(data, 'PRAGMA user_version=2')
  assert.equal(pid(), original)
  restored()
  const auto = run(randomUUID(), 'apply', 'throw')
  assert.equal(auto.state, 'rolled-back')
  assert.notEqual(pid(), original)
  restored()
  const crash = randomUUID()
  run(crash, 'apply', 'exit')
  assert.equal(run(crash, 'status').state, 'applying')
  assert.equal(run(crash, 'rollback').state, 'rolled-back')
  restored()
  const op = randomUUID()
  const installed = run(op)
  assert.equal(installed.state, 'pending')
  assert.deepEqual(
    installed.peers.map((p: any) => p.personality),
    ['test'],
  )
  assert.equal(sha(binary), installed.sha256)
  waitFor(
    () => readFileSync(f('iap/logs/test/telegram-test.log'), 'utf8').includes('RUN ' + next + ' ' + pid()),
    'no runtime output',
  )
  assert.equal(run(op, 'apply').peers[0].pid, pid())
  assert.equal(run(randomUUID()).state, 'rejected')
  sql(data, "INSERT INTO user_data VALUES ('after activation')")
  // A later schema or unrelated manifest must block rollback without
  // touching the installed process. Undo only this synthetic fault.
  const livePid = pid()
  const goodStamp = readFileSync(stamp, 'utf8')
  put(stamp, goodStamp + ' ')
  assert.equal(run(op, 'rollback').state, 'recovery-required')
  assert.equal(pid(), livePid)
  put(stamp, goodStamp)
  sql(data, 'PRAGMA user_version=3')
  assert.equal(run(op, 'rollback').state, 'recovery-required')
  assert.equal(pid(), livePid)
  sql(data, 'PRAGMA user_version=2')
  const other = sha(data)
  assert.equal(run(op, 'rollback').state, 'rolled-back')
  restored()
  assert.equal(sha(data), other)
  const last = randomUUID()
  assert.equal(run(last).state, 'pending')
  assert.equal(run(op, 'rollback').state, 'unknown')
  assert.equal(run(last, 'commit').state, 'committed')
  assert.equal(run(last, 'rollback').state, 'rejected')
  assert.notEqual(sha(binary), before)
  console.log(
    'PASS real signed process replacement, crash recovery, exact rollback, data retained, no inactive peer restart',
  )
} finally {
  const result = cli(['fixture-stop'])
  assert.equal(result.status, 0, result.stderr + ' inspect ' + home)
  rmSync(home, { recursive: true, force: true })
}
