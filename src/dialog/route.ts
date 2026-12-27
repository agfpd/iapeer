// The Web sender, its subprocess and the addressed supervisor do not
// share a lifetime. Carry the decision through the journal, not an env
// var or an untrusted field of FRAME_DIALOG. No probe from the PTY loop.
import { findPeer, readPeersIndex, type PeerRecord } from '../registry/index.ts'
import { isEphemeralPeer, isLaunchdManaged, loadLifecycleConfig } from '../lifecycle/index.ts'
import { selectFailoverRuntime } from '../lifecycle/failover.ts'
import { cachedCodexPermission } from '../daemon/quotaRecovery.ts'

export interface RoutePin {
  cwd: string
  preferred: string
  runtimes: string[]
  ownerCwd: string
  ephemeral: boolean
  launchd: boolean
  permission?: string
}

export function pinRoute(peer: PeerRecord, ownerCwd: string, env: NodeJS.ProcessEnv): RoutePin {
  return {cwd:peer.cwd, preferred:peer.runtime, runtimes:peer.runtimes, ownerCwd,
    ephemeral:isEphemeralPeer(peer.cwd), launchd:isLaunchdManaged(peer.personality,env)}
}

export function sameWebRoute(env: NodeJS.ProcessEnv, runDir: string, actor: string, peer: string,
    runtime: string, pin: RoutePin): boolean {
  try {
    const cfg = loadLifecycleConfig(env)
    if (!actor.startsWith('web-') || cfg.supervisorRunDir !== runDir) return false
    const index = readPeersIndex({env})
    const t = findPeer(index,peer), owner = findPeer(index,actor.slice(4))
    if (owner?.intelligence !== 'natural' || !owner.runtimes.includes('web') || owner.cwd !== pin.ownerCwd ||
        t?.intelligence !== 'artificial' || t.cwd !== pin.cwd || t.runtime !== pin.preferred ||
        !t.runtimes.includes(runtime) || JSON.stringify(t.runtimes) !== JSON.stringify(pin.runtimes) ||
        pin.launchd !== isLaunchdManaged(peer,env) || pin.ephemeral !== isEphemeralPeer(t.cwd)) return false
    const now = selectFailoverRuntime(cfg,t,undefined,Date.now(),[],env)
    if (now.ok) return (now.value.runtime ?? t.runtime) === runtime
    return runtime === 'codex' && !!pin.permission && cachedCodexPermission(cfg,env,t) === pin.permission
  } catch { return false }
}
