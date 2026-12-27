// Private Web bridge. Message bytes have exactly one destination: native input
// on an observed Codex TUI, OR a separate, explicitly acknowledged legacy route.
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { noteWorkOrigin } from '../lifecycle/workOrigin.ts'
import { pinLegacySleep } from '../dialog/migration.ts'
import { isValidName, MAX_ATTACHMENTS, MAX_MESSAGE_LEN } from '../core/constants.ts'
import { pinRoute, sameWebRoute } from '../dialog/route.ts'
import { err, ok } from '../core/errors.ts'
import { resolveCallerIdentity, resolveIdentity } from '../identity/index.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { isLaunchdManaged, loadLifecycleConfig, setLastDelivered, wakeOrSpawn } from '../lifecycle/index.ts'
import { noteNatural } from '../lifecycle/assessment.ts'
import { routeSend } from '../transport/index.ts'
import { cachedCodexPermission, makeInboundRuntimeSelector } from '../daemon/quotaRecovery.ts'
import { makeContinuityGate } from '../daemon/continuity.ts'
import { defaultRunDir } from '../supervisor/paths.ts'
import { sessionAlive } from '../supervisor/client.ts'
import { hostSessionReady } from '../launch/ptyHost.ts'
import { writeFileAtomic } from '../storage/index.ts'
import { activeBinding, liveHostToken, readIndex, subagentView } from '../dialog/binding.ts'
import { legacyHostToken, selectedDialog } from '../dialog/selection.ts'
import { dialogEvents } from '../dialog/events.ts'
import { dispatchDialog, waitDialog } from '../dialog/dispatch.ts'
import { dialogInput, hasDialogRequest } from '../dialog/input.ts'
import type { DialogReceipt } from '../dialog/types.ts'

function args(rest: string[]) {
  const [verb, peer, ...more] = rest, attachments: string[] = []
  const flags = new Map<string,string>()
  const allowed: Record<string,string[]> = {
    pin:['thread-id','confirm-reload'],
    events:['cursor'], status:['request-id'], send:['request-id','message-file','attachment','queue'],
    legacy:['request-id','message-file','attachment','host-token'],
  }
  if (!isValidName(peer) || !Object.hasOwn(allowed,verb)) throw Error('invalid dialog verb or peer')
  for (let i=0;i<more.length;i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(more[i])
    if (!m || !allowed[verb].includes(m[1]) || flags.has(m[1])) throw Error('unexpected option')
    const name = m[1]
    if (name === 'queue' && m[2] !== undefined) throw Error('invalid queue')
    const val = name === 'queue' ? 'true' : m[2] ?? more[++i]
    if (!val || val.startsWith('--')) throw Error('missing value')
    if (name === 'attachment') attachments.push(val)
    else flags.set(name,val)
  }
  return {verb,peer,attachments,flags}
}

function readMessage(file: string) {
  const fd = file === '-' ? 0 : openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (file !== '-' && !fstatSync(fd).isFile()) throw Error('not a message file')
    const bytes = Buffer.allocUnsafe(MAX_MESSAGE_LEN * 4 + 1)
    let size = 0
    while (size < bytes.length) {
      const n = readSync(fd,bytes,size,bytes.length-size,null)
      if (!n) break
      size += n
    }
    if (size === bytes.length) throw Error('message too large')
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,size))
    if (text.length > MAX_MESSAGE_LEN) throw Error('message too large')
    return text
  } finally { if (file !== '-') closeSync(fd) }
}

function legacyToken(dir: string, identity: string, env: NodeJS.ProcessEnv) {
  if (hostSessionReady(identity,env,dir)) return legacyHostToken(dir,identity)
}

export async function dialogCommand(env: NodeJS.ProcessEnv, out: (s:string)=>void, rest: string[]): Promise<number> {
  const json = (r: unknown, code=0) => { out(JSON.stringify(r)+'\n'); return code }
  const {verb,peer,flags,attachments} = args(rest)
  if (verb === 'pin') {
    const pinned = await pinLegacySleep(env,peer,flags.get('thread-id') ?? '',flags.get('confirm-reload'))
    return json({version:1,peer,pinned},pinned ? 0 : 2)
  }
  const index = readPeersIndex({env}), local = resolveIdentity({env}), caller = resolveCallerIdentity(local,index)
  if (caller.runtime !== 'web' || caller.intelligence !== 'natural' || realpathSync(local.cwd) !== realpathSync(caller.cwd))
    throw Error('not a registered Web owner')
  const actor = caller.address, runDir = defaultRunDir(env), identity = 'codex-' + peer
  const target = findPeer(index,peer)
  if (verb === 'events') {
    if (target?.intelligence !== 'artificial') throw Error('not an agent')
    return json(dialogEvents(runDir,peer,flags.get('cursor'),target.cwd,caller.address))
  }
  const requestId = flags.get('request-id') ?? ''
  const reply = (r: DialogReceipt) => json(r, r.state === 'unsupported' ? 4 : r.state === 'conflict' ? 3 : r.state === 'not-accepted' ? 2 : 0)
  const base = {version:1 as const, peer, requestId}
  const reject = (reason:string) => reply({...base,state:'not-accepted',reason})
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)) return reject('invalid-request')
  const file = flags.get('message-file')
  const status = verb === 'status'
  if (!status && !file) throw Error('need --message-file')
  if (attachments.length > MAX_ATTACHMENTS) return reject('invalid-attachments')
  const input = file ? {message:readMessage(file), attachments, queue:flags.has('queue')} : undefined
  const legacy = verb === 'legacy'
  const hostToken = flags.get('host-token')
  const routeFile = join(runDir,'dialog','routes',actor,requestId+'.json')
  const common = {env,runDir,actor,peer,requestId}
  const never = async ():Promise<never> => { throw Error('existing request cannot be resubmitted') }
  const prior = () => dialogInput({...common,input,prepare:never,dispatch:never})
  const digest = createHash('sha256').update(JSON.stringify([peer,input])).digest('hex')
  const conflict = () => reply({...base,state:'conflict',reason:'request-id-conflict'})
  const attempt = routeFile+'.legacy'
  // Never return a second dispatchable legacy offer. The decision binds
  // the ID even when an older, non-idempotent IAP client holds custody.
  const exclusive = (path:string, data:unknown) => {
    mkdirSync(dirname(path),{mode:0o700,recursive:true})
    const tmp = path+'.'+randomUUID()+'.tmp'
    try {
      writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true})
      try { linkSync(tmp,path) }
      catch (e:any) { if (e.code === 'EEXIST') return false; throw e }
      const dir = openSync(dirname(path),'r')
      try { fsyncSync(dir) } finally { closeSync(dir) }
      return true
    } finally { rmSync(tmp,{force:true}) }
  }
  const existing = async () => {
    const record = JSON.parse(readFileSync(routeFile,'utf8'))
    if (record.peer !== peer || (!status && record.digest !== digest)) return conflict()
    if (record.offer) {
      const runtime = record.offer
      if (!status && (!legacy || !record.hostToken || hostToken !== record.hostToken)) return conflict()
      if (record.hostToken && existsSync(attempt)) {
        const result = JSON.parse(readFileSync(attempt,'utf8'))
        return reply({...base,runtime,state:result.state ?? 'review',reason:result.reason ?? 'legacy-host'})
      }
      return reply({...base,runtime,state:'review',reason:record.hostToken ? 'legacy-host' : 'legacy-runtime'})
    }
    if (legacy) return conflict()
    if (record.refusal) return reply({...base,runtime:'codex',state:'not-accepted',reason:record.refusal})
    if (hasDialogRequest(runDir,actor,peer,requestId)) return reply(await prior())
    return reply({...base,runtime:'codex',state:'review',reason:'incomplete-claim'})
  }
  if (legacy) {
    if (!hostToken || !input || !existsSync(routeFile)) return reject('legacy-host-changed')
    const record = JSON.parse(readFileSync(routeFile,'utf8'))
    if (record.peer !== peer || record.digest !== digest || record.offer !== 'codex' ||
        record.hostToken !== hostToken) return conflict()
    if (!exclusive(attempt,{})) return existing()
    const cfg = loadLifecycleConfig(env), runtime = 'codex'
    const checkLegacy = () => sameWebRoute(env,runDir,actor,peer,runtime,record.route) &&
      !record.route.ephemeral && legacyToken(runDir,identity,env) === hostToken
    if (!checkLegacy()) {
      writeFileAtomic(attempt,JSON.stringify({state:'not-accepted',reason:'legacy-host-changed'}))
      return reject('legacy-host-changed')
    }
    if (cfg.assessmentDir) noteNatural(cfg.assessmentDir,peer)
    // No wake, retry, inflight replay, quota failover or second selection.
    const result = await routeSend(caller,{personality:peer,runtime,message:input.message,attachments},
      {env,continuityGate:makeContinuityGate(cfg,env),notifierGuard:checkLegacy,
       selectAgentRuntime:()=>ok({runtime,eligible:false,guard:checkLegacy}),
       noteInflight:note=>noteWorkOrigin(cfg,{...note,ts:Date.now()}),
       noteDelivered:()=>setLastDelivered(cfg,identity)})
    const state = result.ok && !result.value.unconfirmed && !result.value.queued ? 'delivered' : 'review'
    writeFileAtomic(attempt,JSON.stringify({state}))
    return reply({...base,runtime,state,reason:'legacy-host'})
  }
  if (existsSync(routeFile)) return existing()
  if (status || hasDialogRequest(runDir,actor,peer,requestId)) return reply(await prior())
  if (target?.intelligence !== 'artificial' || !input) return reject('not-an-agent')
  const cfg = loadLifecycleConfig(env)
  const route = pinRoute(target,caller.cwd,env)
  const {ephemeral} = route
  const observed = !ephemeral && target.runtimes.includes('codex') ? liveHostToken(runDir,identity) : undefined
  const initial = observed ? activeBinding(runDir,identity) : undefined
  const selection = await makeInboundRuntimeSelector(cfg,env)(target,undefined,caller)
  if (!selection.ok) return reject('route-unavailable')
  const runtime = selection.value.runtime ?? target.runtime
  if (selection.value.guard) route.permission = cachedCodexPermission(cfg,env,target)
  const valid = () => sameWebRoute(env,runDir,actor,peer,runtime,route) && (selection.value.guard?.() ?? true)
  if (!valid()) return reject('route-changed')
  const reservation = {peer,digest}
  if (runtime !== 'codex') {
    if (!['claude','opencode'].includes(runtime) || input.queue) return reject('route-changed')
    if (!exclusive(routeFile,{...reservation,offer:runtime})) return existing()
    return reply({...base,state:'unsupported',runtime,reason:'legacy-runtime'})
  }
  if (!ephemeral && observed) {
    const token = legacyToken(runDir,identity,env)
    if (token && token === observed && !initial && !input.queue) {
      if (!exclusive(routeFile,{...reservation,offer:runtime,hostToken:token,route})) return existing()
      return reply({...base,state:'unsupported',runtime,reason:'legacy-host',hostToken:token})
    }
  }
  if (!exclusive(routeFile,reservation)) return existing()
  if (cfg.assessmentDir) noteNatural(cfg.assessmentDir,peer)
  const gate = makeContinuityGate(cfg,env)
  let receipt: DialogReceipt | undefined
  const submit = async () => dialogInput({
    ...common,input,route,...(ephemeral ? {ephemeral:{cfg,cwd:target.cwd}} : {}),
    prepare: async () => {
      if (!valid() || (observed && initial?.hostToken !== observed)) throw Error('route changed')
      let expected:string | undefined
      if (!initial && !sessionAlive(runDir,identity)) {
        if (isLaunchdManaged(peer,env)) throw Error('launchd-owned')
        const last = selectedDialog(env,identity,runDir)
        const w = await wakeOrSpawn({personality:peer,runtime,task:'',suppressInitialPrompt:true,workInput:true,
          dialogGuard:valid,continueWork:!!last?.fileKey,dialogResume:last?.fileKey ? last.threadId : null},{cfg,env})
        if (w.status !== 'READY') throw Error('wake failed')
        expected = w.dialogRoot
      }
      const b = await waitDialog(runDir,identity)
      if (!initial && ((expected && expected !== b.threadId) ||
          readIndex(runDir,identity).intervals.find(i=>i.generation === b.generation)?.epoch !== b.epoch))
        throw Error('initial TUI selection changed')
      if ((initial && initial.epoch !== b.epoch) || realpathSync(b.cwd) !== realpathSync(target.cwd) || !valid() ||
          !hostSessionReady(identity,env,runDir)) throw Error('selection changed')
      return b
    },
    dispatch: async d => {
      if (!valid()) return {state:'refused',reason:'route-changed'}
      const result = await dispatchDialog(runDir,identity,d,valid)
      if (result.state !== 'refused') setLastDelivered(cfg,identity)
      return result
    },
  })
  if (ephemeral) return reply(await submit())
  if (subagentView(runDir,identity)) {
    writeFileAtomic(routeFile,JSON.stringify({...reservation,refusal:'subagent-view'}))
    return reply({...base,runtime,state:'not-accepted',reason:'subagent-view'})
  }
  await gate(identity,true,async () => {
    receipt = await submit()
    // Feed the continuity/assessment gate a real delivery, not merely an RPC
    // acknowledgement. The input has already crossed the native boundary.
    // Explicit queue and late evidence never authorize an eager new session.
    for (const ms of [60,125,220]) {
      if (receipt.state !== 'pending') break
      await Bun.sleep(ms)
      receipt = await dialogInput({...common,prepare:never,dispatch:never})
    }
    if (!['pending','delivered','queued'].includes(receipt.state)) return err('not confirmed')
    return ok({ok:true,delivered_to:{personality:peer,runtime},woke:!initial,ts:new Date().toISOString(),
      queued:receipt.state === 'queued',...(receipt.state !== 'delivered' && {unconfirmed:true as const})})
  })
  if (!receipt) {
    writeFileAtomic(routeFile,JSON.stringify({...reservation,refusal:'transition-not-ready'}))
    return reject('transition-not-ready')
  }
  return reply(receipt)
}
