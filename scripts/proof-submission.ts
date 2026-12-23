// IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission.ts
// Two compiled fixture builds of the candidate, NOT published versions.
// No launchd/network/provider; only temporary files, local children and sockets.
import { updateIapeer } from '../src/update/index.ts'
import { withQueueHandoff, previousSupportsQueue } from '../src/update/handoff.ts'
import { SubmissionStore } from '../src/daemon/submissionStore.ts'
import { loadLifecycleConfig } from '../src/lifecycle/index.ts'
import { cpSync, symlinkSync } from 'node:fs'
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  existsSync,
  copyFileSync,
  mkdirSync,
  rmSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { installIapeer, rollbackIapeer, stampBinaryHealthy } from '../src/install/index.ts'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
const baseline = process.argv.includes('--baseline')
const root = realpathSync(mkdtempSync('/tmp/rc-')),
  path = (x: string) => join(root, x)
const run = path('iap/state/supervisor'),
  sock = path('router.sock'),
  bin = path('sandbox-bin/iapeer')
const port = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
const env = {
  IAPEER_BIN_DIR: path('sandbox-bin'),
  HOME: root,
  IAPEER_ROOT: path('iap'),
  IAPEER_TEST_SANDBOX: '1',
  IAPEER_COMPOSER_QUEUE_TIMEOUT_MS: '100',
  IAPEER_SOCK_DIR: path('s'),
  IAPEER_LAUNCHAGENTS_DIR: path('agents'),
  IAPEER_DAEMON_SOCKET: sock,
  IAPEER_PORT: String(port.port),
  IAPEER_CODEX_BIN: path('mock'),
  CODEX_HOME: path('.codex'),
  PATH: '/usr/bin:/bin',
  IAPEER_READY_GATE_SECS: '6',
  IAPEER_BOOT_DEADLINE_SECS: '8',
}
port.stop()
const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const token = (p: string) => read(join(run, 'codex-' + p + '.pid'))
const cap = (p: string) => read(join(run, 'codex-' + p + '.input-v1')).includes('viewport-v1')
const events = (p: string) =>
  read(path(p + '/events'))
    .trim()
    .split('\n')
const until = async (f: () => boolean, ms = 7000) => {
  const t = Date.now()
  while (!f()) {
    assert(Date.now() - t < ms, 'timeout: ' + f)
    await Bun.sleep(3)
  }
}
const cli = async (args: string[], expected = 0) => {
  const proc = Bun.spawn([bin, ...args], { env, cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  assert.equal(code, expected, JSON.stringify({ args, code, out, err }))
  return out.trim()
}
const send = async (p: string, id: string) => {
  const t = Date.now(),
    out = await cli(['send', p, '--topic', 'sticky', '--from', 'web-source', '--message', 'probe-' + id])
  assert(out.startsWith('delivered to '), out)
  console.log('delivered', p, id, Date.now() - t, 'ms', cap(p) ? 'viewport' : 'legacy')
}
const fleet = async (body?: any) => {
  const res = await fetch('http://localhost/fleet/v1/' + (body ? 'send' : 'snapshot'), {
    unix: sock,
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: { 'Content-Type': 'application/json' },
    proxy: '',
  })
  const data = (await res.json()) as any
  assert(res.ok, JSON.stringify(data))
  return data
}
let daemon: any
const stopDaemon = async () => {
  if (daemon) {
    daemon.kill('SIGTERM')
    await daemon.exited
    daemon = undefined
  }
}
const build = (v: number) => {
  const pkg = JSON.parse(read(join(import.meta.dir, '../package.json')))
  pkg.version = '0.4.' + v
  writeFileSync(path('package.json'), JSON.stringify(pkg))
  const output = path('core' + v)
  for (const [cmd, ...args] of [
    [process.execPath, 'build', '--compile', 'src/cli/index.ts', '--outfile', output],
    ['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', output],
  ]) {
    assert.equal(spawnSync(cmd, args, { cwd: root, stdio: 'inherit' }).status, 0)
  }
}
function stage(v: number) {
  const src = path('core' + v)
  const gates = {
    signStable: () => ({ state: 'skipped-sandbox' as const }),
    verifySignature: (file: string) => {
      assert.equal(spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', file]).status, 0)
      return { state: 'verified' as const }
    },
  }
  if (v === 184 && existsSync(bin)) {
    assert(previousSupportsQueue(env))
    assert.equal(hash(bin + '.prev'), hash(src))
    assert.equal(rollbackIapeer(env, gates).status, 'rolled-back')
    console.log('rollback from .prev')
  } else {
    const result = installIapeer(src, env, { ...gates, build: (from, to) => copyFileSync(from, to) })
    assert.equal(result.binPath, bin)
    if (v === 185) assert.equal(hash(bin + '.prev'), hash(path('core184')))
  }
  assert.equal(hash(src), hash(bin))
}
async function start(v: number) {
  assert.equal(await cli(['version']), '0.4.' + v)
  daemon = Bun.spawn([bin, 'daemon'], { env, cwd: root, stdout: 'ignore', stderr: 'inherit' })
  await until(() => existsSync(sock))
  for (let i = 0; i < 2; i++) assert.equal((await fleet()).version, '0.4.' + v)
  assert(stampBinaryHealthy(env))
  console.log('healthy', v, hash(bin))
}
const fixture = String.raw`
import fs from 'node:fs'
import {basename} from 'node:path'
if(!process.stdin.isTTY) process.exit(1)
process.stdin.setRawMode(true)
const peer=basename(process.cwd()), id=peer+'-native', home=process.env.HOME+'/.codex'
const log=s=>fs.appendFileSync('events',s+'\n')
const file=home+'/sessions/rollout-'+id+'.jsonl'
const resume=process.argv.includes('resume')
const exists=fs.existsSync(file)
log((resume?'resume:'+process.argv[process.argv.indexOf('resume')+1]:'fresh')+':'+Number(exists))
if(exists!==resume) process.exit(9)
const fd=fs.openSync(file,'a')
let buffer='',turn='',draft=''
const row=(type,payload)=>fs.writeSync(fd,JSON.stringify({type,timestamp:new Date().toISOString(),payload})+'\n')
const event=(type,extra={})=>row('event_msg',{type,turn_id:turn,...extra})
if(!exists) row('session_meta',{id,cwd:process.cwd()})
else row('event_msg',{type:'resume'})
const show=()=>process.stdout.write('\x1b[H\x1b[2K› '+(draft||'\x1b[2mAsk anything\x1b[0m')+'\r\nready')
show()
const finish=()=>{event('task_complete',{last_agent_message:'ok',completed_at:Date.now()/1000});log('done:'+turn);turn=''}
setInterval(()=>{
 if(turn && !fs.existsSync('hold'))finish()
 if(draft && fs.existsSync('clear')){draft='';show();log('clear')}
},20)
process.stdin.on('data',b=>{
 buffer+=b
 if(buffer.endsWith('\x1b[201~'))log('paste:'+(/probe-([A-Z])/.exec(buffer)?.[1]??'?'))
 if(buffer==='human'){draft=buffer;buffer='';show();log('draft');return}
 if(!buffer.endsWith('\r'))return
 if(draft || !/^\x1b\[200~[^\x1b]*\x1b\[201~\r$/.test(buffer)){log('bad-input');process.exit(3)}
 const text=buffer.slice(6,-7);buffer=''
 turn=/probe-([A-Z])/.exec(text)[1]
 log('paste+CR:'+turn)
 if(turn==='I' && fs.existsSync('hide'))return
 event('task_started')
 row('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]})
 event('item_completed',{item:{type:'UserMessage',content:[{type:'text',text}]}})
 fs.appendFileSync(home+'/history.jsonl',JSON.stringify({session_id:id,text})+'\n')
 if(!fs.existsSync('hold'))finish()
})
`
const peers = ['canary', 'active']
try {
  for (const d of ['iap', '.local/bin', '.codex/sessions', 'canary/.iapeer', 'active/.iapeer', 'source', 'agents', 's'])
    mkdirSync(path(d), { recursive: true })
  writeFileSync(path('fixture.mjs'), fixture)
  writeFileSync(path('mock'), '#!/bin/sh\nexec "' + process.execPath + '" "' + path('fixture.mjs') + '" "$@"\n', {
    mode: 0o700,
  })
  const registry = path('iap/peers-profiles.json')
  writeFileSync(
    registry,
    JSON.stringify({
      version: 2,
      peers: [
        ...peers.map((personality) => ({
          personality,
          cwd: path(personality),
          intelligence: 'artificial',
          runtime: 'codex',
          runtimes: ['codex', 'claude'],
        })),
        {
          personality: 'source',
          cwd: path('source'),
          runtime: 'telegram',
          runtimes: ['telegram', 'web'],
          intelligence: 'natural',
        },
      ],
    }),
  )
  const profiles = peers.map((p) => path(p + '/.iapeer/peer-profile.json'))
  peers.forEach((p, i) =>
    writeFileSync(
      profiles[i],
      JSON.stringify({
        personality: p,
        default_runtime: 'codex',
        runtimes: ['codex', 'claude'],
        intelligence: 'artificial',
        custom: { preserve: 1 },
      }),
    ),
  )
  if (baseline) {
    const archive = spawnSync('git', ['archive', 'v0.4.182', 'src'], {
      cwd: join(import.meta.dir, '..'),
      maxBuffer: 64 * 1024 * 1024,
    })
    assert.equal(archive.status, 0)
    assert.equal(spawnSync('tar', ['xf', '-'], { cwd: root, input: archive.stdout }).status, 0)
  } else cpSync(join(import.meta.dir, '../src'), path('src'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../node_modules'), path('node_modules'))
  mkdirSync(path('source/.iapeer'))
  writeFileSync(
    path('source/.iapeer/peer-profile.json'),
    JSON.stringify({ personality: 'source', default_runtime: 'telegram', runtimes: ['telegram', 'web'] }),
  )
  const first = baseline ? 182 : 184
  build(first)
  if (!baseline) build(185)
  stage(first)
  await start(first)
  const db = new SubmissionStore(loadLifecycleConfig(env).stateDir)
  const telegram = async (args: string[], expected = 0) => {
    const proc = Bun.spawn([bin, ...args], {
      env: { ...env, PEER_IDENTITY: 'telegram-source' },
      cwd: path('source'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    assert.equal(code, expected, JSON.stringify({ args, code, out, err }))
    return JSON.parse(out)
  }
  const protocol = !baseline && await telegram(['submission', '--protocol'])
  if (!baseline) assert(protocol.ready && protocol.version === 2)
  let counter = 0
  if (!baseline) {
    const id = 'v2:1:' + crypto.randomUUID()
    const pin = ['--store-id', protocol.storeId]
    const attempt = ['submit', 'canary', '--message', 'probe-rejected', '--request-id']
    assert.equal((await telegram([...attempt, crypto.randomUUID()], 4)).state, 'expired')
    assert.equal((await telegram([...attempt, id, '--store-id', crypto.randomUUID()], 6)).reason, 'store-id')
    assert.equal((await telegram([...attempt, 'v2:2:' + crypto.randomUUID(), ...pin], 6)).reason, 'sequence')
    assert.equal((await telegram([...attempt, id, ...pin, '--attachment', path('absent')], 2)).reason, 'attachment-invalid')
    for (const extra of [[], ['--release'], ['--release']])
      assert.equal((await telegram(['submission', id, ...pin, ...extra], 2)).reason, 'attachment-invalid')
    counter = (await telegram(['submission', '--protocol'])).maxAccepted
    assert.equal(counter, 1)
  }
  const ids = new Map()
  const submit = async (letter: string) => {
    const id = ids.get(letter) ?? 'v2:' + (++counter) + ':' + crypto.randomUUID()
    ids.set(letter, id)
    const r = await telegram([
      'submit',
      'canary',
      '--store-id', protocol.storeId,
      '--request-id',
      id,
      '--message',
      'probe-' + letter,
      '--topic',
      'sticky',
    ])
    assert(['queued', 'sending', 'delivered', 'review'].includes(r.state), JSON.stringify(r))
    return r
  }
  const legacy = async (letter: string) => {
    const result = (
      await fleet({
        from: 'web-source',
        personality: 'canary',
        runtime: 'codex',
        message: 'probe-' + letter,
        topic: 'sticky',
      })
    ).result
    assert.equal(result.queuedBy, 'composer', JSON.stringify(result))
    ids.set(letter, result.requestId)
  }
  writeFileSync(path('active/hold'), '')
  await send('active', 'A')
  await send('canary', 'B')
  const active = token('active'),
    old = token('canary')
  assert(active && old && cap('canary'))
  const draft = async () => {
    const s = await Bun.connect({ unix: join(run, 'codex-canary.sock'), socket: { data() {} } })
    const frame = (type: number, payload: Buffer) => {
      const b = Buffer.alloc(5)
      b[0] = type
      b.writeUInt32BE(payload.length, 1)
      return Buffer.concat([b, payload])
    }
    s.write(frame(1, Buffer.from([0, 100, 0, 24])))
    s.write(frame(0, Buffer.from('human')))
    await until(() => events('canary').includes('draft'))
    await Bun.sleep(150)
    return s
  }
  const mcp = async (letter: string) => {
    const res = await fetch('http://localhost/mcp', {
      unix: sock,
      method: 'POST',
      proxy: '',
      headers: {
        'x-iapeer-identity': 'web-source',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'send_to_peer',
          arguments: { personality: 'canary', runtime: 'codex', message: 'probe-' + letter, topic: 'sticky' },
        },
      }),
    })
    const data = await res.text()
    const json = JSON.parse(data.startsWith('{') ? data : data.split('data: ')[1])
    if (json.result.isError) return json.result.content[0].text
    const r = JSON.parse(json.result.content[0].text)
    assert.equal(r.queuedBy, 'composer')
    ids.set(letter, r.requestId)
    return r.queuedBy
  }
  const entered = await draft()
  await legacy('C')
  if (baseline) {
    await stopDaemon()
    await start(182)
    writeFileSync(path('canary/clear'), '')
    await until(() => events('canary').includes('clear'))
    entered.end()
    await Bun.sleep(1500)
    assert(!events('canary').includes('paste:C'))
    assert(read(join(loadLifecycleConfig(env).eventLogDir, 'delivery.log')).includes('composer-delivery'))
    console.log('BASELINE: .182 ACK queued C, restart failed it, no C paste after clear')
    db.close()
  } else {
    await Promise.all([submit('D'), submit('D')])
    assert.equal(await mcp('E'), 'composer')
    await Promise.all([submit('X'), legacy('Y'), mcp('Z')])
    const expected = db
      .outstanding()
      .map((r: any) => [...ids].find(([key, value]) => value === r.requestId)?.[0])
      .join('')
    assert.equal(expected.slice(0, 3), 'CDE')
    assert.deepEqual(expected.slice(3).split('').sort(), ['X', 'Y', 'Z'])
    const prefix = 'B' + expected + 'F'
    const waits = () =>
      read(join(loadLifecycleConfig(env).eventLogDir, 'delivery.log'))
        .split('\n')
        .filter((l) => l.includes('reason=composer-wait'))
    await until(() => waits().length === 1)
    const order = () =>
      events('canary')
        .filter((x) => x.startsWith('paste+CR:'))
        .map((x) => x.slice(-1))
        .join('')
    const restart = async (v: number, letter: string) => {
      assert.match(await mcp('Q'), /NOT accepted/)
      await stopDaemon()
      assert.equal((await submit(letter)).state, 'queued')
      await start(v)
      assert.equal(token('active'), active)
      assert.equal(token('canary'), old)
    }
    const updated = await updateIapeer({
      env,
      currentVersion: '0.4.184',
      resolveVersion: () => '0.4.185',
      runInstall: () => {
        assert.equal(order(), 'B')
        stage(185)
        return true
      },
      verifyInstalledSignature: () => {},
      restartDaemon: () => ({ state: 'restarted' }),
      waitHealthy: async () => {
        await restart(185, 'F')
        return { healthy: true }
      },
      recycleInfraJobs: () => [],
      stampHealthy: () => true,
    })
    assert.equal(updated.status, 'updated', JSON.stringify(updated))
    await submit('D')
    await Bun.sleep(700)
    assert.equal(waits().length, 1)
    assert.equal(order(), 'B')
    writeFileSync(path('canary/clear'), '')
    await until(() => events('canary').includes('clear'))
    entered.end()
    await until(() => order() === prefix, 20000)
    await until(() => !db.depth('canary'))
    assert.equal((await submit('F')).state, 'delivered')
    await submit('G')
    await until(() => events('canary').includes('paste:G'))
    await withQueueHandoff(env, async (mark) => {
      assert.equal(order(), prefix + 'G')
      stage(184)
      mark()
      await restart(184, 'H')
    })
    await until(() => !db.depth('canary'), 15000)
    assert.equal(order(), prefix + 'GH')
    assert.equal((await telegram(['submission', ids.get('H'), '--store-id', protocol.storeId])).state, 'delivered')
    writeFileSync(path('canary/hide'), '')
    await submit('I')
    await until(() => db.outstanding().some((r: any) => r.state === 'review'), 25000)
    await stopDaemon()
    await start(184)
    await submit('J')
    await until(() => !db.depth('canary'), 15000)
    assert.equal(order(), prefix + 'GHIJ')
    assert.equal((await submit('I')).state, 'review')
    assert.equal((await submit('J')).state, 'delivered')
    assert.equal(token('active'), active)
    assert.equal(token('canary'), old)
    assert.equal(events('active').includes('done:A'), false)
    const received = read(path('.codex/history.jsonl'))
      .trim()
      .split('\n')
      .map((l) => /probe-([A-Z])/.exec(JSON.parse(l).text)?.[1])
      .join('')
    assert.equal(received, 'A' + prefix + 'GHJ')
    console.log('PASS: native history', received, 'retained unknown I without retry, J delivered after restart')
    db.close()
  }
} finally {
  await stopDaemon()
  for (const p of peers) {
    console.log(p, events(p))
    if (token(p)) await cli(['supervisor', 'kill', 'codex-' + p, '--run-dir', run])
  }
  await Bun.sleep(400)
  if (peers.every((p) => !token(p))) rmSync(root, { recursive: true, force: true })
  else console.log('inspect', root)
}
