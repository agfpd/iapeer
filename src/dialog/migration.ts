// A pre-W29 CLI did not witness UI selections. For intentional Web
// continuation use the *last delivered work*, not a guess about whichever
// editor, agent or interactive shell last touched this cwd.
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { isValidName } from '../core/constants.ts'
import { resolveCallerIdentity, resolveIdentity } from '../identity/index.ts'
import { readAcceptance, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { readFirstLine } from '../launch/adapters/transcriptTail.ts'
import { codexParentMeta, fileKey } from '../launch/codexTurn.ts'
import { nativeCodexProof } from '../transport/codexProof.ts'
import { findPeer, readPeersIndex } from '../registry/index.ts'
import { writeFileAtomic } from '../storage/index.ts'
import { hasFailoverFresh, sessionQuarantined } from '../lifecycle/failover.ts'
import { hasFreshNext, hasIdleReaped, hasNewEager, isEphemeralPeer, isLaunchdManaged, isStopped,
  loadLifecycleConfig, withWakeLock, type LifecycleConfig } from '../lifecycle/index.ts'
import { readContinuity } from '../lifecycle/continuityStore.ts'
import { bindingsPath, liveHostToken } from './binding.ts'

const sealPath = (dir:string, id:string) => join(dir,'dialog',id,'migration.json')
export const hasLegacySeal = (cfg:LifecycleConfig,id:string) =>
  !!cfg.supervisorRunDir && existsSync(sealPath(cfg.supervisorRunDir,id))
const digest = (data:string) => createHash('sha256').update(data).digest('hex')
const owner = (cfg: LifecycleConfig,id:string) => readFileSync(join(cfg.stateDir,id+'.last-hosting'),'utf8').trim()
const work = (cfg: LifecycleConfig,id:string) => readFileSync(join(cfg.stateDir,id+'.work-origin.json'),'utf8')
const stamp = (cfg: LifecycleConfig,id:string) => readFileSync(join(cfg.stateDir,id+'.idle-reaped'),'utf8').trim()
type Seal = {
  v:1; identity:string; cwd:string; ref:string; path:string; key:string; size:number; sha256:string
  host:string; park:string; origin:string; manual:boolean; actor?:string
}

function offline(dir:string,id:string) {
  return !['.pid','.sock','.serve.json'].some(s=>existsSync(join(dir,id+s))) && !existsSync(bindingsPath(dir,id))
}

// A snapshot contains no transcript or copy of an IAP envelope. Freeze the
// exact closed document; reject even a same-inode same-length rewrite.
function fileProof(env:NodeJS.ProcessEnv,cwd:string,ref:string,path:string,key:string) {
  const home = env.CODEX_HOME || join(env.HOME || homedir(),'.codex')
  if (!isDeliveryUuid(ref) || !path.endsWith('-'+ref+'.jsonl') ||
      !realpathSync(path).startsWith(realpathSync(join(home,'sessions'))+'/')) return
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || fileKey(st) !== key) return
    const meta = JSON.parse(readFirstLine(path) ?? 'null')
    if (!codexParentMeta(meta,ref) || meta.payload.source !== 'cli' || meta.payload.history_mode !== 'paginated' ||
        meta.payload.originator !== 'codex-tui' || realpathSync(meta.payload.cwd) !== realpathSync(cwd)) return
    const sha = createHash('sha256'), chunk = Buffer.allocUnsafe(256*1024)
    for (let pos=0;pos<st.size;) {
      const n = readSync(fd,chunk,0,Math.min(st.size-pos,chunk.length),pos)
      if (!n) return
      sha.update(chunk.subarray(0,n))
      pos+=n
    }
    const after = fstatSync(fd)
    if (after.size !== st.size || after.ctimeMs !== st.ctimeMs) return
    return {size:st.size,sha256:sha.digest('hex')}
  } finally { closeSync(fd) }
}

function candidate(cfg:LifecycleConfig,env:NodeJS.ProcessEnv,identity:string,cwd:string,manualRef?:string): Seal | undefined {
  const dir = cfg.supervisorRunDir!
  const host = owner(cfg,identity), park = stamp(cfg,identity)
  const raw = work(cfg,identity), e = JSON.parse(raw)
  if (!offline(dir,identity) || !/^host:[1-9]\d* .+/.test(host) || !Number.isFinite(Date.parse(park)) ||
      e.identity !== identity || e.runtime !== 'codex' || e.personality !== identity.slice(6) ||
      (!manualRef && e.sessionToken !== host) || realpathSync(e.cwd) !== realpathSync(cwd)) return
  const id = e.nativeDeliveryId ?? e.pendingDeliveryId
  if (!isDeliveryUuid(id)) return
  const receipt = readAcceptance(dir,id)
  if (!receipt || receipt.snapshot.dialog || receipt.status !== 'delivered' || receipt.resolution) return
  const home = env.CODEX_HOME || join(env.HOME || homedir(),'.codex')
  if (realpathSync(receipt.home) !== realpathSync(home)) return
  const proof = nativeCodexProof({...e,supervisorRunDir:dir},env)
  if (!proof || proof.dialogEpoch || (manualRef && proof.rolloutId !== manualRef)) return
  const {rollout:path, rolloutId:ref, input:{rolloutKey:key}} = proof
  const file = fileProof(env,cwd,ref,path,key)
  if (!file || sessionQuarantined(cfg,identity,ref)) return
  return {v:1,identity,cwd,host,park,origin:digest(raw),manual:!!manualRef,ref,path,key,...file}
}

function unchanged(cfg:LifecycleConfig,b:Seal) {
  return b.host === owner(cfg,b.identity) && b.park === stamp(cfg,b.identity) &&
    b.origin === digest(work(cfg,b.identity)) && offline(cfg.supervisorRunDir!,b.identity)
}

export function legacyContinuation(cfg:LifecycleConfig,env:NodeJS.ProcessEnv,identity:string,cwd:string) {
  const dir = cfg.supervisorRunDir
  if (!dir || !identity.startsWith('codex-')) return
  try {
    const file = sealPath(dir,identity)
    if (!existsSync(file)) return candidate(cfg,env,identity,cwd)
    const b:Seal = JSON.parse(readFileSync(file,'utf8'))
    if (b.v !== 1 || b.identity !== identity || b.cwd !== cwd || !unchanged(cfg,b)) return
    const actual = fileProof(env,cwd,b.ref,b.path,b.key)
    if (actual && actual.size === b.size && actual.sha256 === b.sha256 && !sessionQuarantined(cfg,identity,b.ref)) return b
  } catch { return }
}

function capture(cfg:LifecycleConfig,env:NodeJS.ProcessEnv,peer:string,manualRef?:string,actor?:string,check=false) {
  const id = 'codex-'+peer, dir = cfg.supervisorRunDir!
  if (!dir || !hasIdleReaped(cfg,id) || !offline(dir,id) || isStopped(cfg,id) ||
      hasNewEager(cfg,id) || hasFreshNext(cfg,id) || hasFailoverFresh(cfg,id) || isLaunchdManaged(peer,env)) return false
  const phase = readContinuity(cfg,id)?.phase
  if (phase && phase !== 'delivered' && phase !== 'cancelled') return false
  const dest = sealPath(dir,id)
  if (!manualRef && existsSync(dest)) return false
  const target = findPeer(readPeersIndex({env}),peer)
  if (target?.intelligence !== 'artificial' || !target.runtimes.includes('codex') || isEphemeralPeer(target.cwd)) return false
  if (existsSync(dest)) return legacyContinuation(cfg,env,id,target.cwd)?.ref === manualRef
  const b = candidate(cfg,env,id,target.cwd,manualRef)
  if (!b || !unchanged(cfg,b)) return false
  if (!check) writeFileAtomic(dest,JSON.stringify({...b,actor})+'\n')
  return true
}

// Same local OS authority as update, not a new remote grant. A hosted
// installer additionally has to name the exact ORIGINAL delivery, from
// its own registered working directory and hosting. Never a Web verb.
function operator(cfg:LifecycleConfig,env:NodeJS.ProcessEnv,peer:string,delivery?:string) {
  if (!env.PEER_IDENTITY && !env.PEER_RUNTIME && !env.PEER_PERSONALITY && !env.IAPEER_HOST_TOKEN && !delivery)
    return 'operator'
  if (!env.PEER_IDENTITY || !env.IAPEER_HOST_TOKEN || !isDeliveryUuid(delivery)) return
  const local=resolveIdentity({env})
  const caller=resolveCallerIdentity(local,readPeersIndex({env}))
  if (caller.intelligence !== 'artificial' || !['codex','opencode','claude'].includes(caller.runtime) ||
      caller.personality === peer || caller.address !== env.PEER_IDENTITY ||
      realpathSync(local.cwd) !== realpathSync(caller.cwd) ||
      liveHostToken(cfg.supervisorRunDir!,caller.address) !== env.IAPEER_HOST_TOKEN) return
  const origin=JSON.parse(work(cfg,'codex-'+peer))
  if (origin.nativeDeliveryId !== delivery || origin.identity !== 'codex-'+peer) return
  return caller.address
}

export function checkLegacyPin(env:NodeJS.ProcessEnv,peer:string,ref:string,delivery?:string) {
  if (!isValidName(peer) || !isDeliveryUuid(ref)) return false
  try {
    const cfg = loadLifecycleConfig(env)
    const actor = operator(cfg,env,peer,delivery)
    return !!actor && capture(cfg,env,peer,ref,actor,true)
  } catch { return false }
}

export async function pinLegacySleep(env:NodeJS.ProcessEnv,peer:string,ref:string,delivery?:string) {
  if (!checkLegacyPin(env,peer,ref,delivery)) return false
  const cfg = loadLifecycleConfig(env)
  return withWakeLock(cfg,'codex-'+peer,async()=> {
    try {
      const actor = operator(cfg,env,peer,delivery)
      return !!actor && capture(cfg,env,peer,ref,actor)
    } catch { return false }
  })
}

/** Startup and supervisor scan, not a per-event or hot polling path. */
export function captureLegacySleepers(cfg:LifecycleConfig,env:NodeJS.ProcessEnv) {
  try {
    for (const t of readPeersIndex({env}).peers) {
      if (t.intelligence !== 'artificial' || !t.runtimes.includes('codex')) continue
      try { capture(cfg,env,t.personality) } catch { /* incomplete evidence never grants a selection */ }
    }
  } catch { /* unavailable registry: retry on the next scan */ }
}

// Preserve just the last receipt during a live embedded generation, a
// capability-reload awaiting confirmation, or a failed snapshot attempt.
export function retainLegacyReceipt(cfg:LifecycleConfig,r:AcceptanceRecord) {
  const dir=cfg.supervisorRunDir!
  if (!dir || r.status !== 'delivered' || r.snapshot?.dialog || !/^codex-[a-z][a-z0-9-]{0,31}$/.test(r.identity)) return false
  try {
    if (existsSync(bindingsPath(dir,r.identity)) || existsSync(sealPath(dir,r.identity))) return false
    const e=JSON.parse(work(cfg,r.identity))
    return e.identity === r.identity && (e.nativeDeliveryId ?? e.pendingDeliveryId) === r.id
  } catch (e:any) { return e.code !== 'ENOENT' }
}
