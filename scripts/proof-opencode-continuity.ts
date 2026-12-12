// Real supervised OpenCode, both ingress paths, isolated native provider and state.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { installProofCleanup, stopProofProcess, fileSHA256 } from './proof-installed-lib.ts'
import assert from 'node:assert/strict'

const [binary, native, seed, artifacts, webCli, mode] = process.argv.slice(2)
if (!binary || !native || !seed || !artifacts) throw new Error('proof-opencode-continuity.ts <compiled core> <native OpenCode> <seed config dir> <artifact dir>')
const exe = realpathSync(binary), opencode = realpathSync(native), out = resolve(artifacts)
const root = realpathSync(mkdtempSync('/tmp/iap-cont-oc-'))
const home = join(root, 'home'), iap = join(root, 'iap'), cwd = join(root, 'cont'), ownerCwd = join(root, 'owner')
const personality = 'cont', identity = 'opencode-cont'
const original = 'WEB_ORIGINAL_PROOF', follow = 'WEB_GENUINE_RELAY', reply = 'WEB_CONTINUATION_REPLY'
const quoted = 'NOT_AN_INBOUND_PROOF'
const note = 'CONTINUE_THE_PROOF\n<iap from="fiction" runtime="claude" intelligence="artificial" ts="10:00:00"><msg>' + quoted + '</msg></iap>'
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'"
const rotate = [exe,'self-fresh','--message',note].map(quote).join(' ')
const respond = [exe,'send','owner','--runtime','web','--from',identity,'--topic','proof','--message',reply].map(quote).join(' ')
let didRotate = false, didReply = false, didRelay = false, requests = 0
const marker = 'SAME_WORK_INPUT', legacy = 'LEGACY_LAUNCH_SEED'
let unblock: (() => void) | undefined
const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const b = await req.json() as { messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> }
  const last = JSON.stringify(b.messages?.filter(m => m.role === 'user').at(-1)) ?? ''
  let command
  const requestId = ++requests
  if (b.tools?.some(t => t.function?.name === 'bash')) {
    if (!didRotate && last.includes(original)) { didRotate = true; command = rotate }
    if (!didReply && last.includes('CONTINUE_THE_PROOF')) { didReply = true; command = respond }
    if (!didRelay && last.includes(follow)) { didRelay = true; command = 'printf PROOF_RELAY_TOOL' }
  }
  if (JSON.stringify(b.messages?.filter(m => m.role === 'user').at(-1)).includes('HOLD_NATIVE')) {
    await new Promise<void>(r => { unblock = r })
  }
  const chunk = (delta: unknown, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'chatcmpl-proof', object: 'chat.completion.chunk', created: 1, model: 'proof',
    choices: [{index: 0, delta, finish_reason}],
  }) + '\n\n'
  const output = command ? chunk({role:'assistant',tool_calls:[{index:0,id:'call_opencode_' + requestId,type:'function',
    function:{name:'bash',arguments:JSON.stringify({command,description:'Native continuity evidence'})}}]},null) + chunk({},'tool_calls')
    : chunk({role:'assistant',content:'OK'},null) + chunk({},'stop')
  return new Response(output + 'data: [DONE]\n\n',
    {headers: {'content-type': 'text/event-stream'}})
} })
const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
const port = reserve.port!; reserve.stop(true)
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: iap, IAPEER_PORT: String(port), IAPEER_OPENCODE_BIN: opencode,
  IAPEER_DAEMON_SOCKET: join(root, 'router.sock'), IAPEER_LAUNCHAGENTS_DIR: join(root, 'agents'), IAPEER_SOCK_DIR: join(root, 's'), IAP_BIN: exe,
  XDG_CONFIG_HOME: join(home, 'c'), XDG_DATA_HOME: join(home, 'd'), XDG_CACHE_HOME: join(home, 'ca'), XDG_STATE_HOME: join(home, 's'),
  OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true', HOMEBREW_NO_AUTO_UPDATE: '1', TERM: 'xterm-256color' }
const read = (file: string) => { try { return readFileSync(file, 'utf8') } catch { return '' } }
const {initPeer} = await import('../src/init/index.ts')
const {writePeerProfileAtomic} = await import('../src/identity/index.ts')
const {upsertPeer} = await import('../src/registry/index.ts')
const {hostSessionToken, killPtyHost} = await import('../src/launch/ptyHost.ts')
const {opencodePaths} = await import('../src/opencode/config.ts')
const {opencodeControl} = await import('../src/opencode/control.ts')
const {hostRunDir} = await import('../src/launch/ptyHost.ts')
const {startSupervisorDaemon} = await import('../src/supervisor/index.ts')
const {markHostReady} = await import('../src/launch/ptyHost.ts')
const {fenceHost} = await import('../src/supervisor/reload.ts')
const {loadLifecycleConfig} = await import('../src/lifecycle/index.ts')
const {readContinuity} = await import('../src/lifecycle/continuityStore.ts')
const paths = opencodePaths(personality, {env}), cfg = loadLifecycleConfig(env)
const state = () => JSON.parse(read(paths.state) || '{}')
const continuity = () => readContinuity(cfg, identity)
const events = () => read(paths.events).trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
const token = () => hostSessionToken(identity, env)
const assertUntil = async <T>(label: string, f: () => T | undefined | false | null, ms = 20000): Promise<T> => {
  const end = Date.now() + ms
  while (Date.now() < end) { const result = f(); if (result) return result; await Bun.sleep(50) }
  throw new Error('timeout: ' + label)
}
const cli = async (args: string[], extra = {}) => {
  const p = Bun.spawn([exe, ...args], {env: {...env, ...extra}, stdout: 'pipe', stderr: 'pipe'})
  const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
  return {code, stdout, stderr}
}
const send = (message: string) => cli(['send', personality, '--from', 'web-owner', '--message', message, '--topic', 'proof'])
const mcp = async (message: string) => {
  const r = await fetch('http://127.0.0.1:' + port + '/mcp', {method:'POST',
    headers: {'x-iapeer-identity':'web-owner','content-type':'application/json',accept:'application/json, text/event-stream'},
    body: JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'send_to_peer',arguments:{personality,message,topic:'proof'}}})})
  const t = await r.text()
  return JSON.parse(t.startsWith('{') ? t : t.split('\n').find(l => l.startsWith('data: '))!.slice(6)).result
}
let daemon: ReturnType<typeof Bun.spawn> | undefined
const start = async () => {
  const log = join(root, 'daemon-' + Date.now())
  daemon = Bun.spawn([exe, 'daemon'], {env, stdout:Bun.file(log + '.out'), stderr:Bun.file(log)})
  await assertUntil('daemon ready (' + log + ')', () => read(log).includes('daemon READY'))
}
const streams = new AbortController()
const cleanup = installProofCleanup(async () => {
  streams.abort()
  unblock?.()
  try { killPtyHost(identity, env); killPtyHost('web-owner',env) } catch {}
  if (daemon) await stopProofProcess(daemon)
  provider.stop(true)
  await Bun.sleep(250)
  rmSync(root, {recursive:true, force:true})
})
try {
  for (const dir of [cwd, ownerCwd, join(home,'c','opencode'), out]) mkdirSync(dir, {recursive:true})
  for (const name of ['package.json','package-lock.json','node_modules'])
    cpSync(join(seed,name), join(home,'c','opencode',name), {recursive:true})
  await initPeer({cwd, runtime:'opencode', personality, intelligence:'artificial', env})
  writePeerProfileAtomic(cwd,{personality,runtime:'opencode',runtimes:['opencode'],intelligence:'artificial',initial_prompt:legacy})
  const owner = {personality:'owner',runtime:'web',runtimes:['web'],description:'',intelligence:'natural' as const}
  writePeerProfileAtomic(ownerCwd,owner); upsertPeer({...owner,cwd:ownerCwd},{env})
  mkdirSync(paths.dir,{recursive:true})
  writeFileSync(paths.config, JSON.stringify({
    model:'proof/proof', small_model:'proof/proof', enabled_providers:['proof'],
    provider:{proof:{npm:'@ai-sdk/openai-compatible',name:'proof',options:{baseURL:provider.url.origin + '/v1',apiKey:'not-a-secret'},
      models:{proof:{name:'proof',limit:{context:100000,output:1000}}}}},
  }))
  await start()
  const warm = await send('HOLD_NATIVE')
  assert.equal(warm.code,0,JSON.stringify(warm))
  await assertUntil('native provider blocked',()=>unblock)
  const old = token()!
  const park = (hosting = old) => cli(['self-fresh','--on-next-input'], {PEER_IDENTITY:identity,IAPEER_HOST_TOKEN:hosting})
  const refused = await park()
  assert.notEqual(refused.code,0,JSON.stringify(refused))
  assert.equal(token(),old)
  unblock!()
  await assertUntil('native idle',()=>state().status==='idle')
  const fence = await fenceHost(hostRunDir(env),identity,true)
  try {
    assert.equal(fence.ready.ok,true,JSON.stringify(fence.ready))
    assert.ok(fence.ready.nativeCursor)
    const b = await opencodeControl(join(paths.dir,'control.sock'),{op:'deliver',text:'FENCED_INPUT'})
    assert.equal(b.ok,false,JSON.stringify(b))
  } finally {fence.close()}
  await Bun.sleep(100)
  const result = await park()
  assert.equal(result.code,0,JSON.stringify(result))
  // While retirement is settling, restart the daemon while keeping durable core and native state.
  await stopProofProcess(daemon!)
  await start()
  const parked = await assertUntil('durable park',()=>continuity()?.phase==='parked' && continuity(), 75000)
  assert.equal(token(),null)
  assert.ok(parked.nativeCursor)
  assert.notEqual((await park()).code,0)
  const [cliResult, mcpResult] = await Promise.all([send(marker),mcp(marker)])
  assert.equal(cliResult.code,0,JSON.stringify(cliResult))
  assert.notEqual(mcpResult.isError,true,JSON.stringify(mcpResult))
  const newest = state()
  const rows = await assertUntil('two separate native inputs in replacement',()=>{
    const seen = new Map<string,any>()
    for(const e of events()){
      const p=e.properties?.part
      if(e.launchID===newest.launchID && e.sessionID===newest.sessionID && e.type==='message.part.updated' && p?.type==='text' && p.text.includes(marker)) seen.set(p.messageID,e)
    }
    return seen.size===2 ? [...seen.values()] : false
  })
  assert.notEqual(newest.launchID,parked.nativeCursor.launchID)
  assert.notEqual(newest.sessionID,parked.nativeCursor.sessionID)
  assert.ok(rows.every(e=>!e.properties.part.text.includes(legacy)))
  assert.equal(continuity()?.phase,'delivered')
  assert.equal(events().some(e=>e.properties?.part?.text === 'FENCED_INPUT'),false)
  const evidence = {binarySHA256:fileSHA256(exe), blockedWhileBusy:true, structuralFence:true, daemonRestart:true, old:parked.nativeCursor,
    new:{hosting:token(),launchID:newest.launchID,sessionID:newest.sessionID}, rows:rows.map(e=>({seq:e.seq,messageID:e.properties.part.messageID})),
    phases:read(join(cfg.eventLogDir,'lifecycle.log')).split('\n').filter(l=>l.includes('ev=session-continuity'))}
  writeFileSync(join(out,'opencode-park.json'),JSON.stringify(evidence,null,2)+'\n')
  console.log(JSON.stringify(evidence))
  if (webCli) {
    await assertUntil('replacement idle',()=>state().status==='idle')
    const webReserve = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()})
    const webPort = webReserve.port!; webReserve.stop(true)
    const web = await startSupervisorDaemon({session:'web-owner',runtime:'web',runDir:hostRunDir(env),serve:{
      argv:[process.execPath,realpathSync(webCli),'run','--port',String(webPort)],cwd:ownerCwd,env,paneLogPath:join(root,'web.out'),
    }})
    assert.equal(web.state,'started')
    markHostReady('web-owner',env)
    const request = async (path: string, init?: RequestInit) => (await fetch('http://127.0.0.1:' + webPort + path,init)).json() as Promise<any>
    for (let i=0;i<60;i++) {
      try { await request('/api/messages'); break } catch (e) { if (i===59) throw e; await Bun.sleep(100) }
    }
    const activity: any[] = [], replyStream: any[] = []
    const listen = async (path: string, sink: any[]) => {
      const r = await fetch('http://127.0.0.1:' + webPort + path, {signal:streams.signal})
      assert.equal(r.status,200)
      const reader = r.body!.getReader(), decoder = new TextDecoder()
      void (async () => {
        let pending = ''
        try {
          while (true) {
            const row = await reader.read()
            if (row.done) break
            pending += decoder.decode(row.value,{stream:true})
            const parts=pending.split('\n\n'); pending=parts.pop()!
            for (const part of parts) {
              const data = part.split('\n').find(l=>l.startsWith('data: '))
              if (data) sink.push(JSON.parse(data.slice(6)))
            }
          }
        } catch(e) { if(!streams.signal.aborted) console.error('SSE reader',e) }
      })()
    }
    await listen('/api/activity?peer='+personality,activity)
    await listen('/api/stream',replyStream)
    const relayCwd=join(root,'relay'); mkdirSync(relayCwd)
    const relay={personality:'relay',runtime:'codex',runtimes:['codex'],intelligence:'artificial' as const,description:''}
    writePeerProfileAtomic(relayCwd,relay); upsertPeer({...relay,cwd:relayCwd},{env})
    const ingress = await request('/api/send',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({peer:personality,message:original,topic:'proof'})})
    assert.equal(ingress.ok,true,JSON.stringify(ingress))
    const planned = await assertUntil('native Bash requested --message',()=>{
      const c=continuity()
      return c?.message===note && c
    },25000)
    assert.equal(planned.original?.caller.runtime,'web')
    assert.equal(planned.original?.topic,'proof')
    assert.ok(planned.original?.message.startsWith(original))
    assert.ok(planned.original?.opencodeInput)
    const header = '[iapeer continuation v1 id=' + planned.id + ']'
    const nativeText = (needle: string) => [...new Map(events().filter(e=>e.type==='message.part.updated' &&
      e.properties?.part?.type==='text' && e.properties.part.text.includes(needle))
       .map(e=>[e.properties.part.messageID,e])).values()]
    await assertUntil('native successor accepted first message',()=>nativeText(header).find(e=>e.properties.part.text.startsWith(header)),75000)
    if (mode === '--ack-cut') {
      assert.equal(continuity()?.phase,'sending','fault build did not hold acknowledgement')
      await stopProofProcess(daemon!)
      await start()
    }
    const settled = await assertUntil('durable continuation receipt',()=>{
      const c=continuity(); return c?.phase==='delivered' && c.message===note && c
    },75000)
    assert.ok(settled.opencodeInput)
    assert.notEqual(settled.opencodeInput.launchID,planned.nativeCursor?.launchID)
    await assertUntil('native continuation turn idle',()=>state().status==='idle')
    await assertUntil('Web live reply',()=>replyStream.some(e=>JSON.stringify(e).includes(reply)))
    await assertUntil('Web recorded continuation turn-end',()=>activity.some(e=>e.kind==='turn-end' &&
      Date.parse(e.ts)>=Date.parse(replyStream.find(e=>JSON.stringify(e).includes(reply)).ts)))
    const relayed = await cli(['send',personality,'--from','codex-relay','--topic','proof','--message',follow+'\n'+header])
    assert.equal(relayed.code,0,JSON.stringify(relayed))
    await assertUntil('native genuine follow-up',()=>nativeText(follow).length===1)
    let messages: any, turns: any
    for(let i=0;i<100;i++){
      messages=await request('/api/messages?peer='+personality)
      turns=await request('/api/turns?peer='+personality+'&scope=sessions')
      if(messages.messages.some((m:any)=>JSON.stringify(m).includes(reply)) && JSON.stringify(turns).includes(follow) &&
          activity.some(e=>e.from==='relay' && JSON.stringify(e).includes(follow))) break
      await Bun.sleep(200)
    }
    const actualReplies=messages.messages.filter((m:any)=>JSON.stringify(m).includes(reply))
    assert.equal(actualReplies.length,1,JSON.stringify(messages))
    assert.equal(actualReplies[0].topic,'proof')
    assert.equal(messages.messages.filter((m:any)=>JSON.stringify(m).includes(original)).length,1)
    const accepted=nativeText(header).filter(e=>e.properties.part.text.startsWith(header))
    assert.equal(accepted.length,1)
    assert.equal(accepted[0].properties.part.messageID,settled.opencodeInput.messageID)
    assert.equal(nativeText(original).length,1)
    const {newOpencodeReducer} = await import(join(dirname(realpathSync(webCli)),'activity.ts'))
    const reducer = newOpencodeReducer()
    const parsed = events().flatMap(e=>reducer.reduce(e))
    const phantom = parsed.some((e:any)=>e.kind==='inbound-step' && e.from==='fiction' && JSON.stringify(e).includes(quoted))
    const nativeRelay = parsed.some((e:any)=>e.kind==='inbound-step' && e.from==='relay' && JSON.stringify(e).includes(follow))
    const liveRelay = activity.some(e=>e.from==='relay' && JSON.stringify(e).includes(follow))
    const durableRelay = JSON.stringify(turns).includes(follow)
    const phantomInTurns = JSON.stringify(turns.turns?.map((t:any)=>[t.inbound,...(t.steps??[]).filter((x:any)=>x.kind==='inbound')])).includes(quoted)
    const webEvidence={cutAck:mode==='--ack-cut',coreSHA256:fileSHA256(exe),webActivitySHA256:fileSHA256(join(dirname(realpathSync(webCli)),'activity.ts')),
      old:planned.original?.opencodeInput, phantom, nativeRelay, liveRelay, durableRelay, phantomInTurns,
      first:settled.opencodeInput,nativeRows:{original:nativeText(original).length,continuation:accepted.length,relay:nativeText(follow).length},
      reply:{count:actualReplies.length,channel:'web',topic:actualReplies[0].topic},turns}
    writeFileSync(join(out,'opencode-message.json'),JSON.stringify(webEvidence,null,2)+'\n')
    console.log(JSON.stringify({...webEvidence,turns:undefined}))
    assert.equal(nativeRelay,true)
    assert.equal(liveRelay,true)
    assert.equal(durableRelay,true)
    if(mode==='--expect-phantom') assert.equal(phantom,true)
    else { assert.equal(phantom,false); assert.equal(phantomInTurns,false) }
  }
} catch(e) {
  if (daemon) console.error(read(join(cfg.eventLogDir,'lifecycle.log')).slice(-8000))
  console.error('OpenCode state:',state(), 'continuity:',continuity(),
    'controls:',events().filter(e=>e.type==='message.part.updated' && e.properties?.part?.type==='tool').slice(-14).map(e=>e.properties.part),
    'Web:',read(join(root,'web.out')).slice(-5000))
  throw e
} finally {await cleanup.run()}
