// Run with IAPEER_TEST_SANDBOX=1 bun scripts/proof-notifier-inline.ts <notifier repo> <legacy|mixed|inline>
// Same script on 0.4.179 for the legacy control. Only the reverse CLI is a recording sink.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { startDaemon } from '../src/daemon/index.ts'
import { startPtyHost, killPtyHost, hostSessionAlive, markHostReady } from '../src/launch/ptyHost.ts'

const [src, mode] = process.argv.slice(2)
assert(process.env.IAPEER_TEST_SANDBOX === '1' && src && mode && ['legacy','mixed','inline'].includes(mode))
const cli = realpathSync(join(src,'src/cli.ts'))
const root = realpathSync(mkdtempSync('/tmp/inl-'))
const env = { HOME: root, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1', IAPEER_SOCK_DIR: join(root,'s'),
  IAPEER_LAUNCHAGENTS_DIR: join(root,'agents'), IAPEER_DAEMON_SOCKET: join(root,'router.sock'),
  PATH: root + ':/bin:/usr/bin', IAP_BIN: join(root,'iapeer'), TERM: 'xterm-256color' }
const sink = join(root,'reverse')
const roles = ['timer','watcher']
const read = (file: string) => existsSync(file) ? readFileSync(file,'utf8') : ''
const daemon = await startDaemon({ env, port: 0 })
try {
  writeFileSync(env.IAP_BIN, '#!/bin/sh\necho "$@" >> "$HOME/reverse"\ncat >> "$HOME/reverse"\necho >> "$HOME/reverse"\n', { mode: 0o700 })
  const peers = [...roles,'worker'].map(personality => {
    const cwd = join(root,personality)
    const runtime = personality === 'worker' ? 'codex' : 'notifier'
    const profile = { personality, default_runtime: runtime, runtimes: [runtime], intelligence: runtime === 'codex' ? 'artificial' : 'absent' }
    mkdirSync(join(cwd,'.iapeer'), { recursive: true })
    writeFileSync(join(cwd,'.iapeer/peer-profile.json'), JSON.stringify(profile))
    return { ...profile, cwd }
  })
  writeFileSync(join(root,'peers-profiles.json'), JSON.stringify({ version: 2, peers }))
  for (const role of roles) {
    const identity = 'notifier-' + role
    const started = await startPtyHost({ identity, runtime: 'notifier', env, cwd: join(root,role), paneLogPath: join(root,role+'.log'),
      invocation: { argv: [process.execPath, cli, 'run'], env: { ...env, PEER_PERSONALITY: role, PEER_RUNTIME: 'notifier', PEER_IDENTITY: identity } } })
    assert(started.ok, JSON.stringify(started))
  }
  for (const role of roles) {
    const log = join(root,role+'.log')
    for (let i=0; i<150 && !read(log).includes('"evt":"start"'); i++) await Bun.sleep(25)
    assert(read(log).includes('"evt":"start"'))
    markHostReady('notifier-'+role,env)
  }
  async function send(personality: string, message: string, caller = 'codex-worker') {
    const response = await fetch('http://127.0.0.1:' + daemon.port + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-iapeer-identity': caller, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_to_peer', arguments: {
        personality, message, topic: ' proof ', inline: 'ignored', fromPersonality: 'someone-else' } } }) })
    const raw = await response.text()
    const result = JSON.parse(raw.split('\n').find(l => l.startsWith('data:'))?.slice(5) ?? raw).result
    if (caller !== 'codex-worker') return assert(result.isError, raw)
    assert(!result.isError, raw)
    const data = JSON.parse(result.content[0].text)
    assert.deepEqual(data, result.structuredContent)
    assert(data.ok && !data.queued && data.delivered_to.runtime === 'notifier')
    return data.notifier
  }
  await send('timer','help','codex-unregistered')
  const sleeper = join(root, 'sleeper')
  writeFileSync(sleeper, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 })
  const cases = [
    ['timer','help','helped'], ['watcher','{"cmd":"list"}','listed'], ['timer','broken','rejected'],
    ['timer','{"id":"proof","when":"@every 30m","message":"signal","target":"self"}','registered'],
    ['timer','{"cmd":"list"}','listed'], ['timer','{"cmd":"unregister","id":"proof"}','unregistered'],
    ['watcher',JSON.stringify({ id: 'quiet', script: sleeper, target: 'self' }),'registered'],
    ['watcher','{"cmd":"unregister","id":"quiet"}','unregistered'],
  ] as const
  for (const [role, message, expected] of cases) {
    const receipt = await send(role,message)
    if (mode === 'inline') {
      assert.equal(receipt?.outcome, expected, JSON.stringify(receipt))
      assert(receipt.reply && receipt.id)
      const dir = join(root,'state/notifier',role,'inline-v1',receipt.id)
      assert.equal(JSON.parse(read(join(dir,'claimed.json'))).fromPersonality,'worker')
      assert.equal(JSON.parse(read(join(dir,'result.json'))).reply, receipt.reply)
      if (expected === 'registered' || expected === 'unregistered') assert(receipt.reloaded)
      if (message.includes('list') && role === 'timer') assert(receipt.reply.includes('proof'))
    } else if (mode === 'mixed') assert.equal(receipt?.outcome, 'unknown')
    else assert.equal(receipt, undefined)
    console.log(role, receipt?.outcome ?? 'transport only', receipt?.reply?.length ?? 0)
  }
  const [help, error] = await Promise.all([send('watcher','help'), send('watcher','broken')])
  if (mode === 'inline') {
    assert.equal(help.outcome, 'helped')
    assert.equal(error.outcome, 'rejected')
    assert.notEqual(help.id, error.id)
  }
  await Bun.sleep(300)
  const reverse = read(sink).match(/^send worker --message-file/gm)?.length ?? 0
  assert.equal(reverse, mode === 'inline' ? 0 : cases.length + 2, read(sink))
  console.log({ mode, reverse })
} catch (e) {
  for (const role of roles) console.error(read(join(root,role+'.log')).slice(-1000))
  throw e
} finally {
  await daemon.close()
  for (const role of roles) killPtyHost('notifier-'+role,env)
  for (let i=0; i<100 && roles.some(r=>hostSessionAlive('notifier-'+r,env)); i++) await Bun.sleep(25)
  rmSync(root, { recursive: true, force: true })
}
