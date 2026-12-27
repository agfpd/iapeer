import { enabled as assessmentEnabled, activeFor, read as readAssessment, save as saveAssessment } from './assessment.ts'
// Lifecycle — wake-on-miss / supervise / reap. The warm-on-demand core: a dead
// peer is woken (spawned) on demand, its first message delivered, and idle
// sessions are reaped. Consolidated from Spawned-Peer spawner.ts (performSpawn)
// + watcher.ts (boot / ready-gate / idle phases), but with the detached
// per-session watcher COLLAPSED into the daemon: wakeOrSpawn runs boot + ready
// inline (the daemon awaits it) and a single superviseTick drives idle-reap.
//
// HARD SAFETY (H4): the daemon NEVER wakes / reaps / respawns / sweeps a peer
// that has a launchd plist (~/Library/LaunchAgents/com.iapeer.<p>.plist). Such a
// peer is launchd-managed (KeepAlive owns its lifecycle); the daemon touching it
// would race launchd on the live fleet. isLaunchdManaged() is checked FIRST,
// before any wake or reap. wakeOrSpawn refuses a launchd peer; superviseTick and
// sweepZombies skip it. Only daemon-owned (no-plist) peers are managed here.

import type { OpencodeInputRef } from '../opencode/control.ts'
import { activeCodexAccountPark } from './accountlimit.ts'
import { consumeDialog, ephemeralDialogDone, hasPendingDialog, retireDialogRequests } from '../dialog/input.ts'
import { latestBinding, readIndex } from '../dialog/binding.ts'
import { dispatchDialog, waitDialog } from '../dialog/dispatch.ts'
import { readAcceptance } from '../launch/acceptanceStore.ts'
import { deliveryOriginFields, type DeliveryOrigin } from '../core/deliveryOrigin.ts'
import { limitHoldActive, readLimitPark, listLimitParks } from './limitpark.ts'
import { readContinuity, saveContinuity } from './continuityStore.ts'
import { noteHostingGeneration, noteWorkOrigin } from './workOrigin.ts'
import { hasLegacySeal, legacyContinuation } from '../dialog/migration.ts'
import { selectedDialog } from '../dialog/selection.ts'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import * as lockfile from 'proper-lockfile'
import {
  INFRA_RUNTIME_LIST,
  STATE_DIR,
  LOGS_DIR,
  isRuntime,
  resolveSockDir,
  type Runtime,
} from '../core/constants.ts'
import { buildProcessAddress, buildSocketPath, parseSessionName } from '../core/socket.ts'
import { decodeEnvelope, renderEnvelopeForAgent } from '../codec/index.ts'
import { err, ok, type Result } from '../core/errors.ts'
import { capPaneLogs, gcPaneLogs, paneLogGcConfig, paneLogRotateConfig } from '../launch/cmdlog.ts'
import { resolveGlobalRoot } from '../storage/index.ts'
import { resolveMemoryWritableRoots } from '../status/index.ts'
import { approvalModeOf, readPeerProfile, resolveIdentity, type ApprovalMode } from '../identity/index.ts'
import {
  ephemeralQueueDepth,
  listQueuedIdentities,
  peekPersonalityTask,
  removeEphemeralTask,
} from './queue.ts'
import { findPeer, publicPeerSummary, readPeersIndex, type PeerRecord, type PublicPeerSummary } from '../registry/index.ts'
// Ф3: launch = HOW to bring up ONE session (runtime-agnostic primitive + adapter).
// lifecycle decides WHEN/HOW-MANY and delegates the bring-up to launch.
import {
  getAdapter,
  launch,
  launchAgentsDir,
  launchdLabel,
  type LaunchConfig,
  type LaunchSpec,
} from '../launch/index.ts'
import { composeSystemPrompt, gatherPromptInput } from '../launch/composeSystemPrompt.ts'
import { clearHostReady, hostRunDir, hostSessionAlive, hostSessionReady, hostSessionToken, hostStartedMs, killPtyHost, listHostedPeers, markHostReady } from '../launch/ptyHost.ts'
import { sessionAlive as hostDaemonAlive } from '../supervisor/client.ts'
import { appendLifecycleEvent, superviseLogVerbose } from './eventlog.ts'
import { fenceHost } from '../supervisor/reload.ts'
import { completeReloads, pendingReloads } from '../capability/reloadStore.ts'
import { surfaceFingerprint, writeSurfaceBaseline } from '../capability/surfaces.ts'
import { clearFailoverFresh, hasFailoverFresh, purgeFailoverIdentity, recordFailoverTask, selectFailoverRuntime, sessionQuarantined } from './failover.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

export interface LifecycleConfig {
  /** Process-control namespace, bound when cfg is loaded; never re-resolve it from deps.env. */
  supervisorRunDir?: string
  claudeBin: string
  codexBin: string
  /** OpenCode native binary (docs/20). Optional so hand-built test configs stay valid. */
  opencodeBin?: string
  sockDir: string
  assessmentDir?: string
  stateDir: string // ~/.iapeer/state/lifecycle
  logDir: string // ~/.iapeer/logs/lifecycle
  /** Where the durable lifecycle DECISION log (lifecycle.log) is written
   *  (~/.iapeer/logs/iapeer — next to daemon-stdout/stderr.log, where the first
   *  investigator looks). Routed through cfg — NOT re-resolved from env — so it is
   *  isolated by the same sandbox as stateDir (eventlog.ts). */
  eventLogDir: string
  bootDeadlineSecs: number
  /** Unrecognized boot modal: fail the bring-up once it sat unchanged this long (launch fail-fast). */
  bootModalSecs?: number
  readyGateSecs: number
  idleSecs: number
  /** Crash-loop guard: refuse to (re)launch after this many deaths within the window. */
  crashLoopMax: number
  /** Crash-loop guard: the sliding window (seconds) the death count is measured over. */
  crashLoopWindowSecs: number
  /** wake_policy:ephemeral M2 — the quiet window (seconds of activity-proxy silence)
   *  after which an ARMED ephemeral session (it has sent its outbound reply) is
   *  reaped. Kept SHORT so the M3 serial conveyor drains the peer's next queued task
   *  promptly once its session is truly idle. "Quiet" here is BOTH the transcript proxy
   *  AND the pane-log (TUI render-stream) silent — the pane-log advances ~1s while the
   *  TUI renders a turn (generation OR a tool), so a still-working session is NEVER
   *  reaped mid-turn even though the transcript is momentarily quiet (the live incident
   *  this fixes: an armed worker generating its next step >20s was reaped at age=29s). */
  ephemeralQuietSecs: number
  /** wake_policy:ephemeral — the UNARMED idle bound (seconds): an ephemeral session
   *  that never armed (finished silently / lost its arm to a daemon-restart window)
   *  is reaped after this much TRUE-idle silence (transcript AND pane-log both quiet).
   *  Live case: a worker that ended silently without its final outbound stalled its M3
   *  FIFO for the FULL generic idleSecs (1 h) — with serial drain that blocks the whole
   *  conveyor per silent worker. Bound chosen ≫ a brief no-output gap and ≪ idleSecs.
   *  A still-WORKING silent-tool worker keeps the pane-log fresh via the TUI render, so it
   *  is no longer reaped mid-task — only a genuinely idle/wedged session crosses this. */
  ephemeralUnarmedIdleSecs: number
  /** Wake-lock acquisition retries (proper-lockfile). The budget is intentionally MODEST (a full
   *  boot can exceed it) — an exhausted budget surfaces as a RETRYABLE FAILED, not a raw ELOCKED, so
   *  the sender retries and routeSend logs the outcome. Tunable via IAPEER_WAKE_LOCK_RETRIES. */
  wakeLockRetries: number
}

export function loadLifecycleConfig(env: NodeJS.ProcessEnv = process.env): LifecycleConfig {
  const home = env.HOME?.trim() || homedir()
  const root = resolveGlobalRoot(env)
  const num = (raw: string | undefined, dflt: number): number => {
    const n = parseInt(raw ?? '', 10)
    return Number.isFinite(n) && n > 0 ? n : dflt
  }
  return {
    supervisorRunDir: join(root, STATE_DIR, 'supervisor'),
    claudeBin: env.IAPEER_CLAUDE_BIN ?? join(home, '.local', 'bin', 'claude'),
    codexBin: env.IAPEER_CODEX_BIN ?? 'codex',
    // The official installer's location is not on launchd's PATH; prefer it over a bare name.
    opencodeBin: env.IAPEER_OPENCODE_BIN ?? (existsSync(join(home, '.opencode', 'bin', 'opencode')) ? join(home, '.opencode', 'bin', 'opencode') : 'opencode'),
    sockDir: resolveSockDir(env),
    stateDir: join(root, STATE_DIR, 'lifecycle'),
    assessmentDir: join(root, STATE_DIR, 'iapeer', 'assessment-v1'),
    logDir: join(root, LOGS_DIR, 'lifecycle'),
    eventLogDir: join(root, LOGS_DIR, 'iapeer'),
    bootDeadlineSecs: num(env.IAPEER_BOOT_DEADLINE_SECS, 240),
    bootModalSecs: num(env.IAPEER_BOOT_MODAL_SECS, 20),
    readyGateSecs: num(env.IAPEER_READY_GATE_SECS, 120),
    idleSecs: num(env.IAPEER_IDLE_SECS, 3600),
    crashLoopMax: num(env.IAPEER_CRASHLOOP_MAX, 3),
    crashLoopWindowSecs: num(env.IAPEER_CRASHLOOP_WINDOW_SECS, 300),
    ephemeralQuietSecs: num(env.IAPEER_EPHEMERAL_QUIET_SECS, 20),
    ephemeralUnarmedIdleSecs: num(env.IAPEER_EPHEMERAL_UNARMED_IDLE_SECS, 600),
    wakeLockRetries: (() => {
      const n = parseInt(env.IAPEER_WAKE_LOCK_RETRIES ?? '', 10)
      return Number.isFinite(n) && n >= 0 ? n : 30
    })(),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// H4 — launchd-managed detector (checked FIRST, before any wake/reap)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True iff the peer is launchd-managed: ANY foundation-template always-on plist
 * of the personality exists under ~/Library/LaunchAgents — the legacy base
 * `com.iapeer.<personality>.plist` (also the shape a foreign persistent-peer
 * plist takes) OR a per-runtime `com.iapeer.<personality>.<runtime>.plist`
 * (multi-infra, 0.4.88). A launchd peer is in the launchd domain — KeepAlive
 * owns its lifecycle — and the daemon must be READ-ONLY for it (deliver to it
 * if live, but never wake / reap / respawn / sweep it). This is the hard guard
 * against fighting launchd on the live fleet. H4 stays PERSONALITY-scoped: one
 * launchd-held channel marks the whole peer launchd-owned, same as before.
 */
export function isLaunchdManaged(personality: string, env: NodeJS.ProcessEnv = process.env): boolean {
  // Label + LaunchAgents dir come from the SAME helpers the plist generator uses
  // (launch/launchd.ts), so this H4 detector and installAlwaysOnPlist can never
  // disagree on the scheme. The per-runtime candidates are enumerated from
  // INFRA_RUNTIME_LIST (the same set that gates plist generation) — cheap
  // existsSync probes, no file reads, since this runs on every route/sweep.
  // IAPEER_LAUNCHAGENTS_DIR overrides the dir for tests.
  const dir = launchAgentsDir(env)
  if (existsSync(join(dir, `${launchdLabel(personality)}.plist`))) return true
  return INFRA_RUNTIME_LIST.some(rt => existsSync(join(dir, `${launchdLabel(personality)}.${rt}.plist`)))
}

// ─────────────────────────────────────────────────────────────────────────────
// Session state — what the supervisor walks (daemon-owned sessions only)
// ─────────────────────────────────────────────────────────────────────────────

export interface SessionState {
  identity: string
  runtime: Runtime
  personality: string
  cwd: string
  wokeAt: number
}

function sessionStatePath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.session`)
}

function writeSessionState(cfg: LifecycleConfig, state: SessionState, env: NodeJS.ProcessEnv): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(sessionStatePath(cfg, state.identity), JSON.stringify(state), { mode: 0o600 })
    noteHostingGeneration(cfg, state.identity, hostSessionToken(state.identity, env, cfg.supervisorRunDir ?? hostRunDir(env)))
  } catch {
    /* best-effort — supervision degrades to liveness scan, never blocks a wake */
  }
}

/** Restore readiness after a durable OpenCode first-input checkpoint survived
 * the submitting process. Caller holds the wake lock and has checked native
 * acceptance for this generation. Never adopt a dead, stopped or replaced host. */
export function adoptOpenCodeContinuity(cfg: LifecycleConfig, env: NodeJS.ProcessEnv,
  state: SessionState, hosting: string, topic?: string): void {
  if (state.runtime !== 'opencode' || isStopped(cfg, state.identity) || isLaunchdManaged(state.personality, env) ||
      !hostSessionAlive(state.identity, env) || hostSessionToken(state.identity, env) !== hosting) return
  markHostReady(state.identity, env, hosting)
  writeSessionState(cfg, state, env)
  resetTopics(cfg, state.identity)
  if (topic) addTopic(cfg, state.identity, topic)
  setLastDelivered(cfg, state.identity)
}

/** Drop the supervise session-state. Exported for the STOP verb: a deliberate stop
 *  removes the state with the session so superviseTick never tags the kill as a
 *  death (no crash-loop entry, no reaped-gone death class). */
export function removeSessionState(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(sessionStatePath(cfg, identity), { force: true })
  } catch {
    /* already gone */
  }
}

/** Atomically CLAIM a dead session for reaping: rename `.session` → `.session.reaping`. Returns true
 *  iff THIS caller won the rename. superviseTick runs from BOTH the daemon timer AND the prelude of
 *  every wakeOrSpawn (in whatever process called it), so two passes can see the same dead `.session`
 *  in the same sub-second window; without a claim BOTH would recordDeath, and TWO deaths for ONE real
 *  death can trip the crash-loop guard prematurely (a peer refused to wake for the whole window). The
 *  rename is atomic on a single filesystem — the loser gets ENOENT → false and skips recordDeath/eager.
 *  A leftover `.reaping` (crash mid-reap) is ignored by readSessionStates (it filters `.session`). */
function claimDeadSession(cfg: LifecycleConfig, identity: string): boolean {
  try {
    renameSync(sessionStatePath(cfg, identity), `${sessionStatePath(cfg, identity)}.reaping`)
    return true
  } catch {
    return false // ENOENT — another pass already claimed this death (or the file vanished)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// C1 — durable stopped flag (warm-on-demand stop/start; contract ЖЦ §stop/start,
// Демон §stopped). `stop <peer>` on a warm runtime kills the session AND drops this
// flag → the daemon REFUSES to wake the peer (a DELIBERATE operator halt, not a
// fault — no message queue, the sender gets an explicit "stopped" error). `start`
// clears it (wakeable again). Distinct from idle-reap (temporary; the daemon DOES
// wake on the next message). Lives next to the session-state, in state/lifecycle —
// daemon-owned, durable across restarts. Keyed on IDENTITY (runtime-personality):
// `stop <peer> <runtime>` halts one runtime; the flag is per-runtime presence.
// always-on (launchd) channels carry the same flag since 0.4.152: `stop` sets it next
// to `launchctl disable` + bootout, `start` clears both. For them it is NOT a wake gate
// (the daemon is H4 read-only regardless) but the durable operator intent that every
// implicit bootstrap path (re-provision, runtime update) honors, and `list` shows as ✕.
// ─────────────────────────────────────────────────────────────────────────────

function stoppedFlagPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.stopped`)
}

/** True iff the peer identity carries a durable stop flag (daemon must not wake it). */
export function isStopped(cfg: LifecycleConfig, identity: string): boolean {
  return existsSync(stoppedFlagPath(cfg, identity))
}

/** Drop the durable stop flag (the `stop` verb does this after killing the session). */
export function setStopped(cfg: LifecycleConfig, identity: string): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(stoppedFlagPath(cfg, identity), `${new Date().toISOString()}\n`, { mode: 0o600 })
}

/** Clear the durable stop flag (the `start` verb does this — peer wakeable again). */
export function clearStopped(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(stoppedFlagPath(cfg, identity), { force: true })
  } catch {
    /* already gone */
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle markers — the DAEMON decides fresh-vs-resume by the DEATH CAUSE it
// tracks itself (TARGET redesign). Plain files in state/lifecycle/<identity>.* :
//
//   .idle-reaped : the CLEAN-PARK marker — written when the daemon idle-reaps the
//     session AND by the deliberate `stop` verb (both are daemon/operator-initiated
//     parks, not faults; stop→start must survive ≥ idle-reap).
//     Presence on the next wake = session was parked cleanly = RESUME-eligible.
//     ABSENT on a dead session = it died on its own (crash / self-close) = FRESH.
//     (resolver branch 3.)
//   .new-eager   : set when /new is invoked (owner reset, via `iapeer self-fresh`).
//     Presence on a dead session = the daemon EAGERLY relaunches FRESH (does NOT
//     wait for a message) and injects initial_prompt. Consumed on the relaunch.
//   .deaths      : crash-loop guard — a small JSON ring of recent death epoch-ms.
//   .topic       : the topic the current/last session last WORKED ON (executor
//     fresh-vs-resume discriminator). Written at wake (the boot topic) AND on
//     every live delivery carrying a different non-empty topic (the daemon/CLI
//     compositions wire transport's noteLiveTopic seam to writeTopic — defect:
//     a wake-only marker goes stale over a long session and false-freshes the
//     stop→start resume the clean park promised).
//   .ephemeral-armed : wake_policy:ephemeral M2 — set by the DAEMON when it routes
//     an OUTBOUND send from an ephemeral worker (its single final reply, ADR-006:
//     workers send no intermediate messages, so outbound ⇒ the task is answered).
//     An ARMED live session is reaped by superviseTick after a quiet window
//     (die-after-reply). The marker belongs to the session that sent the outbound:
//     it is cleared on the quiet-reap, on that session's own death, and on the
//     next successful launch — it NEVER survives into a successor session (else a
//     stray marker would quiet-reap the next task before its answer).
//
// Boolean markers carry an ISO timestamp line (audit-friendly); .deaths is a JSON
// array; .topic is the raw topic string.
// ─────────────────────────────────────────────────────────────────────────────

function idleReapedPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.idle-reaped`)
}

/** True iff the identity was idle-reaped by the daemon (→ RESUME-eligible). */
export function hasIdleReaped(cfg: LifecycleConfig, identity: string): boolean {
  return existsSync(idleReapedPath(cfg, identity))
}

/** Write the clean-park marker. Three writers, all deliberate parks: the idle-reap
 *  path in superviseTick, the `stop` verb (park before kill), and superviseTick's
 *  stopped-catch-up branch (a stop that raced the tick). Never a crash path. */
export function setIdleReaped(cfg: LifecycleConfig, identity: string): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(idleReapedPath(cfg, identity), `${new Date().toISOString()}\n`, { mode: 0o600 })
}

/** Consume the idle-reaped marker (the resolver does this on the resume decision). */
export function clearIdleReaped(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(idleReapedPath(cfg, identity), { force: true })
  } catch {
    /* already gone */
  }
}

function lastDeliveredPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.last-delivered`)
}

/** Stamp the moment a live delivery to this session was CONFIRMED (В7). superviseTick folds this into
 *  the idle proxy so a message delivered just as the session crosses idleSecs cannot be reaped out from
 *  under the just-delivered message before the runtime writes its turn record — the receiver's own
 *  process may not have appended the user-turn yet (codex socket-ack lands ok BEFORE ingest), so the
 *  transcript proxy alone would miss it and the reap would silently drop the message behind ok:true. */
export function setLastDelivered(cfg: LifecycleConfig, identity: string, nowMs: number = Date.now()): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(lastDeliveredPath(cfg, identity), String(nowMs), { mode: 0o600 })
  } catch {
    /* best-effort — the transcript proxy still governs; this only ADDS a floor, never removes one */
  }
}

/** Epoch-ms of the last confirmed live delivery to this session, or 0 when none/unreadable. */
export function readLastDelivered(cfg: LifecycleConfig, identity: string): number {
  try {
    const n = parseInt(readFileSync(lastDeliveredPath(cfg, identity), 'utf8').trim(), 10)
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

function newEagerPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.new-eager`)
}

/** True iff the identity carries a /new eager-fresh mark (→ eager fresh + seed). */
export function hasNewEager(cfg: LifecycleConfig, identity: string): boolean {
  return existsSync(newEagerPath(cfg, identity))
}

/** Set the /new eager-fresh mark (the `self-fresh` verb does this before self-kill). */
export function setNewEager(cfg: LifecycleConfig, identity: string): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(newEagerPath(cfg, identity), `${new Date().toISOString()}\n`, { mode: 0o600 })
}

/** Consume the /new eager-fresh mark (the daemon does this on the eager relaunch). */
export function clearNewEager(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(newEagerPath(cfg, identity), { force: true })
  } catch {
    /* already gone */
  }
}

function freshNextPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.fresh-next`)
}

/** True iff the identity carries a LAZY soft-reload mark (→ FRESH on its next natural wake,
 *  re-reading doctrine/fragments from disk). Unlike .new-eager this is NOT eager — no relaunch,
 *  no burst-wake; it only changes the resume decision when the peer next wakes on its own. */
export function hasFreshNext(cfg: LifecycleConfig, identity: string): boolean {
  return existsSync(freshNextPath(cfg, identity))
}

/** Set the lazy soft-reload mark (the `iapeer refresh` verb does this — no kill, no relaunch). */
export function setFreshNext(cfg: LifecycleConfig, identity: string): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(freshNextPath(cfg, identity), `${new Date().toISOString()}\n`, { mode: 0o600 })
}

/** Consume the lazy soft-reload mark (resolveWakeMode does this on the fresh decision). */
export function clearFreshNext(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(freshNextPath(cfg, identity), { force: true })
  } catch {
    /* already gone */
  }
}

function ephemeralArmedPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.ephemeral-armed`)
}

/** True iff the identity's live ephemeral session has sent its outbound reply
 *  (→ quiet-reap candidate). */
export function hasEphemeralArmed(cfg: LifecycleConfig, identity: string): boolean {
  return existsSync(ephemeralArmedPath(cfg, identity))
}

/** Arm the die-after-reply reap — ONLY the daemon's outbound seam does this
 *  (an ephemeral caller's send_to_peer was routed ok). */
export function setEphemeralArmed(cfg: LifecycleConfig, identity: string): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(ephemeralArmedPath(cfg, identity), `${new Date().toISOString()}\n`, { mode: 0o600 })
}

/** Clear the armed mark (quiet-reap done / the armed session died / a new launch). */
export function clearEphemeralArmed(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(ephemeralArmedPath(cfg, identity), { force: true })
  } catch {
    /* already gone */
  }
}

function deathsPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.deaths`)
}

/** Read the crash-loop death ring (epoch-ms timestamps). Garbage → empty. */
export function readDeaths(cfg: LifecycleConfig, identity: string): number[] {
  try {
    const arr = JSON.parse(readFileSync(deathsPath(cfg, identity), 'utf8'))
    return Array.isArray(arr) ? arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : []
  } catch {
    return []
  }
}

/** Append a death epoch-ms to the crash-loop ring (best-effort, bounded). */
export function recordDeath(cfg: LifecycleConfig, identity: string, nowMs: number = Date.now()): void {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  // Keep the ring small — only the most recent matter for the window check.
  const next = [...readDeaths(cfg, identity), nowMs].slice(-16)
  try {
    writeFileSync(deathsPath(cfg, identity), JSON.stringify(next), { mode: 0o600 })
  } catch {
    /* best-effort accounting; never block a reap */
  }
}

/** Count deaths within `windowSecs` of `nowMs` (crash-loop guard input). */
export function countRecentDeaths(
  cfg: LifecycleConfig,
  identity: string,
  windowSecs: number,
  nowMs: number = Date.now(),
): number {
  const cutoff = nowMs - windowSecs * 1000
  return readDeaths(cfg, identity).filter(t => t >= cutoff).length
}

/** Trim the death ring to the window (called on a successful wake to reset the loop). */
export function trimDeaths(
  cfg: LifecycleConfig,
  identity: string,
  windowSecs: number,
  nowMs: number = Date.now(),
): void {
  const cutoff = nowMs - windowSecs * 1000
  const kept = readDeaths(cfg, identity).filter(t => t >= cutoff)
  try {
    if (kept.length === 0) rmSync(deathsPath(cfg, identity), { force: true })
    else writeFileSync(deathsPath(cfg, identity), JSON.stringify(kept), { mode: 0o600 })
  } catch {
    /* best-effort */
  }
}

function topicPath(cfg: LifecycleConfig, identity: string): string {
  return join(cfg.stateDir, `${identity}.topic`)
}

// Per-session TOPIC SET (executor resume discriminator). The `.topic` file holds the
// topics this session lineage has touched — newline-separated, most-recent LAST, deduped
// and capped. A peer can carry several threads in ONE session, so resume matches the
// incoming topic against ANY topic in the set: a later ping on an earlier thread continues
// that session's context instead of starting fresh and redoing work. The set is RESET on a
// FRESH wake (new lineage) and ACCUMULATES on the wake topic + every live delivery topic.
const MAX_SESSION_TOPICS = 16

/** All topics the current session lineage has touched (most-recent last). [] if none. */
export function readTopics(cfg: LifecycleConfig, identity: string): string[] {
  try {
    return readFileSync(topicPath(cfg, identity), 'utf8')
      .split('\n')
      .map(t => t.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

/** The session's MOST-RECENT topic (last in the set), or '' — single-value back-compat read. */
export function readTopic(cfg: LifecycleConfig, identity: string): string {
  const t = readTopics(cfg, identity)
  return t.length ? t[t.length - 1]! : ''
}

/** Is `topic` (non-empty) one of the session lineage's topics? Drives resume-vs-fresh. */
export function hasTopic(cfg: LifecycleConfig, identity: string, topic: string): boolean {
  const t = topic.trim()
  return !!t && readTopics(cfg, identity).includes(t)
}

/** Add a topic to the session's set (most-recent-last, deduped, capped). Empty → no-op.
 *  Two callers: the wake (boot topic, wakeOrSpawn) and live deliveries via the noteLiveTopic
 *  seam (makeNoteLiveTopic) — so the set follows the work, not just the boot. Best-effort. */
export function addTopic(cfg: LifecycleConfig, identity: string, topic: string): void {
  const t = topic.trim()
  if (!t) return
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  try {
    const set = readTopics(cfg, identity).filter(x => x !== t)
    set.push(t)
    writeFileSync(topicPath(cfg, identity), set.slice(-MAX_SESSION_TOPICS).join('\n') + '\n', { mode: 0o600 })
  } catch {
    /* best-effort — topic is a discriminator hint, never blocks a wake */
  }
}

/** Drop the session's topic set — a FRESH wake starts a new lineage with no carried topics. */
export function resetTopics(cfg: LifecycleConfig, identity: string): void {
  try {
    rmSync(topicPath(cfg, identity), { force: true })
  } catch {
    /* best-effort */
  }
}

/**
 * Purge EVERY identity-keyed lifecycle artifact of `<identity>` from stateDir:
 * the marker files (`.stopped` / `.idle-reaped` / `.deaths` / `.topic` /
 * `.new-eager` / `.ephemeral-armed`), the supervise `.session`, the `.wake.lock`
 * and the M3 `.queue/` dir — everything matching `<identity>.*` (the dot
 * delimiter keeps `claude-bob` from ever matching `claude-bob2.*`).
 *
 * Consumer: `iapeer remove` (live defect): a removed peer's stale
 * `.stopped`/`.idle-reaped` survived in state/lifecycle, and a NEWBORN peer
 * REUSING the personality inherited the dead namesake's parking — the daemon
 * refused to wake it (`mode=refused cause=stopped`). Identity-keyed state must
 * die with the registry record. Deliberately NOT called at birth: provision runs
 * on EXISTING peers too (init re-runs), and purging there would erase a parked
 * peer's `.idle-reaped` → its next wake comes up FRESH instead of RESUME
 * (violates «на resume нет потери контекста»).
 *
 * Returns the removed entry names (for the verb's output); never throws.
 */
export function purgeIdentityState(cfg: LifecycleConfig, identity: string): string[] {
  const removed: string[] = []
  // A reused name must not inherit the previous agent's grants or FIFO.
  // Preserve receipts/tombstones so a late retry cannot run against its successor.
  if (cfg.supervisorRunDir && /^codex-[a-z][a-z0-9-]{0,31}$/.test(identity)) {
    const path = join(cfg.supervisorRunDir,'dialog',identity)
    try {
      if (existsSync(path)) {
        renameSync(path,path + '.retired-' + crypto.randomUUID())
        removed.push('dialog/' + identity)
      }
    } catch { /* best effort, like other per-endpoint state */ }
    try { retireDialogRequests(cfg.supervisorRunDir,identity) } catch { /* retained claims still prevent replay */ }
  }
  try { removed.push(...purgeFailoverIdentity(cfg, identity)) } catch { /* best-effort, like marker cleanup below */ }
  let entries: string[]
  try {
    entries = readdirSync(cfg.stateDir)
  } catch {
    entries = [] // no state dir → no markers; the cmdlog purge below still runs
  }
  for (const name of entries) {
    if (!name.startsWith(`${identity}.`)) continue
    try {
      rmSync(join(cfg.stateDir, name), { recursive: true, force: true })
      removed.push(name)
    } catch {
      /* best-effort — a locked/vanished entry must not fail the remove */
    }
  }
  return removed
}

// ─────────────────────────────────────────────────────────────────────────────
// resolveWakeMode — the resume-vs-fresh decision (TARGET redesign). The DAEMON
// decides by the DEATH CAUSE it tracks (.idle-reaped marker), plus peer-type /
// topic — NOT an agent-dropped fresh mark. Takes the adapter's resolveResume as a
// parameter so it is unit-testable without a runtime. The .idle-reaped marker is
// CONSUMED when the default branch acts on it (a wake side-effect).
// ─────────────────────────────────────────────────────────────────────────────

export interface WakeMode {
  resume: boolean
  resumeRef?: string
  /** Set ONLY for an EXPLICIT resume request that found nothing to resume — the
   *  caller must fail loud (never a silent fresh fallback). */
  failReason?: string
  /** Which decision branch fired — the durable "why fresh / why resume" reason.
   *  Logged by wakeOrSpawn: the .idle-reaped marker is CONSUMED inside this
   *  function (branch 3b), so this cause is the only surviving record of it. */
  cause?: string
}

/**
 * True iff the peer of `cwd` is a human-conversational peer — i.e. its local
 * profile declares an `interfaces.telegram` binding (a telegram-fronted dialogue).
 * Such a peer NEVER auto-freshes a resume-eligible wake; only an explicit /new
 * (eager) resets it. A profile read hiccup → not-human (safe default: an executor).
 */
function isHumanConversational(cwd: string): boolean {
  try {
    const ifaces = readPeerProfile(cwd)?.interfaces
    return !!(ifaces && ifaces.telegram != null)
  } catch {
    return false
  }
}

/**
 * True iff the peer of `cwd` declares `wake_policy: "ephemeral"` — a stateless worker
 * that ALWAYS wakes fresh on delivery (never resume), dies after its turn, and whose
 * warm-session deliveries are queued (M3). A profile read hiccup → not-ephemeral (safe
 * default: normal warm-on-demand). When BOTH ephemeral and a telegram interface are
 * set, ephemeral WINS in resolveWakeMode (explicit policy beats the inferred human
 * type) — provision warns on that combination; it should not occur for real workers.
 */
export function isEphemeralPeer(cwd: string): boolean {
  try {
    return readPeerProfile(cwd)?.wake_policy === 'ephemeral'
  } catch {
    return false
  }
}

/** The effective human-approval mode of the peer at `cwd` — `gated` iff its profile
 *  persists it, else the default `yolo`. A profile read hiccup → `yolo` (safe default:
 *  the current-fleet behavior; never gates a peer we cannot read). The single cwd-level
 *  reader the launch/supervisor/fleet paths call (default lives in approvalModeOf). */
export function peerApprovalMode(cwd: string): ApprovalMode {
  try {
    return approvalModeOf(readPeerProfile(cwd))
  } catch {
    return 'yolo'
  }
}

/**
 * Decide resume vs fresh on a wake (TARGET redesign). Branch order:
 *   1. argsResume === false (folder-launch `iapeer <runtime>`) → FRESH.
 *   2. argsResume === true (attach) → RESUME; FAIL-LOUD via resolveResume if there
 *      is nothing to resume (failReason set; never a silent fresh fallback).
 *   3. default (argsResume undefined — a message woke a dead/asleep peer):
 *      a. NOT hasIdleReaped → FRESH. (It died on its own: crash / self-close. A
 *         crash needs a CLEAN fresh, not a re-crashing resume of a broken context;
 *         durable handoff carries continuity.)
 *      b. hasIdleReaped (CONSUME the marker now) → resume-eligible, then by type:
 *         - human-conversational (interfaces.telegram present) → RESUME.
 *         - executor: incomingTopic non-empty AND differs from stored .topic →
 *           FRESH (new work); else (same topic, or no incoming topic) → RESUME.
 */
export function resolveWakeMode(
  cfg: LifecycleConfig,
  identity: string,
  cwd: string,
  argsResume: boolean | undefined,
  resolveResume: (cwd: string) => { ok: boolean; ref?: string; reason?: string },
  incomingTopic?: string,
  /** OC14-1 — marker CONSUMPTION is deferred to the caller: a failed bring-up must not change the
   *  next resume/fresh decision (a crash-looping binary used to eat .idle-reaped, and after the fix the
   *  peer came back FRESH, its context lost). Absent → consume immediately (legacy/test callers). */
  defer?: (consume: () => void) => void,
  /** The waking message is an explicit "continue THIS work" (the limit-resume nudge, docs/19 §9):
   *  in the idle-reaped executor branch it satisfies the topic gate by itself. Never outranks an
   *  owner's /new, a soft-reload, a folder-launch or a crash (those decide before 3b). */
  continueWork?: boolean,
): WakeMode {
  const done = defer ?? ((f: () => void) => f())
  if (hasFailoverFresh(cfg, identity)) {
    done(() => clearFailoverFresh(cfg, identity))
    done(() => clearIdleReaped(cfg, identity))
    return { resume: false, cause: 'provider-failover-fresh' }
  }
  // 1. folder-launch → always fresh. Consume a standing .new-eager too — the mark's
  // promise ("next bring-up is FRESH") is fulfilled by this launch; leaving it would
  // leak an eager relaunch into a LATER, unrelated death.
  if (argsResume === false) {
    done(() => clearNewEager(cfg, identity))
    return { resume: false, cause: 'folder-launch' }
  }
  // 1.5 — a standing .new-eager OUTRANKS EVERYTHING below, including attach-resume
  // (live incident 03.07: a peer self-freshed, its eager relaunch never fired — the
  // dead session carried no .session so the tick never saw it — and the owner's
  // `iapeer list`→Enter attach then RESUMED the old context, defeating the self-fresh
  // entirely). The mark is the owner's explicit "come up FRESH next"; ANY wake that
  // finds it must honor it. Consume-on-fire + clear .idle-reaped (mirror .fresh-next
  // hygiene: a stale clean-park marker must not make a later crash read as resume).
  if (hasNewEager(cfg, identity)) {
    done(() => clearNewEager(cfg, identity))
    done(() => clearIdleReaped(cfg, identity))
    return { resume: false, cause: 'self-fresh-eager' }
  }
  // 2. attach → resume, fail-loud if nothing to resume.
  if (argsResume === true) {
    const r = resolveResume(cwd)
    if (!r.ok) return { resume: false, failReason: r.reason ?? 'resume requested but nothing to resume', cause: 'attach-nothing-to-resume' }
    return { resume: true, resumeRef: r.ref, cause: 'attach' }
  }
  // 3-soft-reload (LAZY fleet refresh, `iapeer refresh`): a `.fresh-next` mark means "come up FRESH on the
  // next natural wake" — re-read doctrine/fragments from disk WITHOUT killing the live session or burst-
  // waking the fleet. Checked at the TOP of branch 3, BEFORE the type/death-cause logic, so it overrides
  // resume for ALL peer types — including telegram-fronted (human-conversational) ones, which otherwise
  // RESUME and chew stale doctrine session-after-session until an explicit /new. Consume-on-fire: clear
  // .fresh-next AND .idle-reaped (mirror the ephemeral hygiene below — else a stale .idle-reaped would make
  // a later CRASH read as a clean park in 3b → RESUME a killed context, exactly the 3a hazard).
  if (hasFreshNext(cfg, identity)) {
    done(() => clearFreshNext(cfg, identity))
    done(() => clearIdleReaped(cfg, identity))
    return { resume: false, cause: 'soft-reload' }
  }
  // 3. default (a message woke a dead/asleep peer): decide by the death cause.
  // 3-ephemeral (M1): a stateless worker starts each NEW job fresh. A core limit nudge
  // continues that same interrupted job, not a second assignment.
  // Consume a stray .idle-reaped marker so it does not accumulate (it has no effect for
  // an ephemeral peer, which never resumes, but keep state tidy).
  if (isEphemeralPeer(cwd)) {
    // A reset nudge is NOT a second queued task: continue the explicitly assigned job's context.
    if (continueWork && hasIdleReaped(cfg, identity)) {
      done(() => clearIdleReaped(cfg, identity))
      const r = resolveResume(cwd)
      return r.ok ? { resume: true, resumeRef: r.ref, cause: 'idle-reaped-continue' } : { resume: false, cause: 'idle-reaped-no-resume' }
    }
    done(() => clearIdleReaped(cfg, identity))
    return { resume: false, cause: 'ephemeral-policy' }
  }
  // 3a. NOT parked-clean → FRESH either way, but tell the two cases apart in the
  // cause: a peer with NO transcript at all never ran here —
  // that is its FIRST-ever wake, not a crash. (A peer whose transcripts were rotated
  // away also reads first-wake — equally honest: there is nothing it could resume.)
  if (!hasIdleReaped(cfg, identity)) {
    return resolveResume(cwd).ok
      ? { resume: false, cause: 'crash-or-self-close' }
      : { resume: false, cause: 'first-wake' }
  }
  // 3b. idle-reaped → resume-eligible. Consume the marker now (it has done its job).
  done(() => clearIdleReaped(cfg, identity))
  // human-conversational dialogue never auto-freshes; only an explicit /new resets it.
  if (isHumanConversational(cwd)) {
    const r = resolveResume(cwd)
    return r.ok
      ? { resume: true, resumeRef: r.ref, cause: 'idle-reaped-human' }
      : { resume: false, cause: 'idle-reaped-human-no-resume' }
  }
  // executor: RESUME is an INTENTIONAL "continue THIS work" signal — it happens ONLY when
  // the incoming message carries a topic that matches the session's topic set. A DIFFERENT
  // topic (new work) OR NO topic at all → FRESH. Rationale: a topicless ping after an idle
  // gap is not a request to resume specific work; defaulting it to resume revived stale
  // context (e.g. a 3-day-old session). The sender opts INTO continuity by passing the topic.
  const topic = incomingTopic?.trim() ?? ''
  if (continueWork) {
    const r = resolveResume(cwd)
    return r.ok
      ? { resume: true, resumeRef: r.ref, cause: 'idle-reaped-continue' }
      : { resume: false, cause: 'idle-reaped-no-resume' }
  }
  if (!topic) return { resume: false, cause: 'idle-reaped-no-topic' }
  // RESUME if the incoming topic matches ANY thread this session lineage worked on — not
  // just the last. Different threads accumulate in one session; a later ping on an earlier
  // thread continues that context. A topic the session never touched → new work → FRESH.
  if (!hasTopic(cfg, identity, topic)) return { resume: false, cause: 'idle-reaped-new-topic' }
  const r = resolveResume(cwd)
  return r.ok
    ? { resume: true, resumeRef: r.ref, cause: 'idle-reaped-resume' }
    : { resume: false, cause: 'idle-reaped-no-resume' }
}

export function readSessionStates(cfg: LifecycleConfig): SessionState[] {
  let files: string[]
  try {
    files = readdirSync(cfg.stateDir)
  } catch {
    return []
  }
  const out: SessionState[] = []
  for (const f of files) {
    if (!f.endsWith('.session')) continue
    try {
      const s = JSON.parse(readFileSync(join(cfg.stateDir, f), 'utf8')) as SessionState
      if (s && s.identity && s.cwd && isRuntime(s.runtime)) out.push(s)
    } catch {
      /* skip garbage */
    }
  }
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// H5 — wake-runtime resolution (registry-based, NO live-socket scan)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Decide which runtime to wake on a miss, WITHOUT scanning live sockets (a dead
 * peer has none — the registry is the only source). Order: an explicit
 * caller-supplied runtime (must be declared) → peer.runtime (registry default)
 * → first of peer.runtimes[] → fail-loud. (blueprint-v2 §H5)
 */
export function resolveWakeRuntime(
  requested: string | undefined,
  peer: PeerRecord,
): Result<Runtime> {
  if (requested) {
    if (!isRuntime(requested)) return err(`invalid runtime "${requested}"`)
    if (peer.runtime !== requested && !peer.runtimes.includes(requested)) {
      return err(`runtime "${requested}" is not declared for "${peer.personality}"`)
    }
    return ok(requested)
  }
  if (peer.runtime) return ok(peer.runtime)
  if (peer.runtimes.length > 0) return ok(peer.runtimes[0])
  return err(`cannot pick a runtime to wake "${peer.personality}"; specify runtime`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Wake lock — serialize wake per identity (idempotent; concurrent = one spawn)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run `fn` while holding an exclusive per-identity lock so two concurrent sends
 * to the same dead peer produce exactly ONE spawn (the second waits, then takes
 * the has-session fast path inside the lock). flock-style advisory lock via
 * proper-lockfile on ~/.iapeer/state/lifecycle/<identity>.wake.lock.
 */
export async function withWakeLock<T>(
  cfg: LifecycleConfig,
  identity: string,
  fn: () => Promise<T>,
): Promise<T> {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  const lockTarget = join(cfg.stateDir, `${identity}.wake.lock`)
  writeFileSync(lockTarget, '', { flag: 'a', mode: 0o600 })
  const release = await lockfile.lock(lockTarget, {
    realpath: false,
    stale: 60_000,
    update: 5_000,
    retries: { retries: cfg.wakeLockRetries, factor: 1.3, minTimeout: 100, maxTimeout: 1_000 },
    // В5 — a compromised wake-lock (mtime-refresh timer fired late, e.g. after system sleep >60s) MUST
    // NOT rethrow from proper-lockfile's timer: unhandled it crashes the whole router and silently drops
    // the in-memory composer queue. Log and continue — a controlled degrade beats killing the daemon.
    onCompromised: (err: Error) => {
      process.stderr.write(`[iapeer] WARN wake-lock compromised for ${identity} (continuing, not crashing): ${err.message}\n`)
    },
  })
  try {
    return await fn()
  } finally {
    await release()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// liveness
// ─────────────────────────────────────────────────────────────────────────────

function sessionAlive(_sock: string, identity: string, env: NodeJS.ProcessEnv = process.env): boolean {
  // pty-only: a peer is alive iff its supervisor session is live (a cheap pid-file check). Routing
  // liveness on the live session (not the `.pty-host` spawn-intent marker) keeps a marker rollback safe
  // on a still-running session. (`_sock` retained for call-site compatibility; no tmux sockets exist.)
  // env sandboxes the run-dir — a test with an injected root must not read the real fleet's liveness.
  return hostSessionAlive(identity, env)
}

/** Death-class tag for a gone session (pty-only). A gone peer is a supervisor session that ended; its
 *  real cause lives in the supervisor exits.log (death-EVENT). There is no tmux server to distinguish
 *  `session-gone` (pane died, server alive) from `server-dead` (server gone). This tag is
 *  observability-only (lifecycle.log trace) and drives no decision. The `death`/`hosted` shape is kept
 *  for the trace schema + call-site compatibility. */
export function classifyGoneSession(_sock: string, _hosted = false): { death: 'server-dead' | 'session-gone'; reason: string } {
  return { death: 'server-dead', reason: 'pty host session ended (supervisor) — cause in exits.log (death-EVENT)' }
}

// ─────────────────────────────────────────────────────────────────────────────
// System-prompt composition for a woken peer (delegates the jq doctrine-merge to
// launch/composeSystemPrompt). The tmux launch + boot/ready + activity-proxy all
// moved to launch/ (Ф3); lifecycle only gathers the inputs and decides when.
// ─────────────────────────────────────────────────────────────────────────────

function gatherSystemFacts(env: NodeJS.ProcessEnv): {
  platform: string
  osVersion: string
  user: string
  hostname: string
  today: string
} {
  const platform =
    process.platform === 'darwin'
      ? 'darwin'
      : process.platform === 'linux'
        ? 'linux'
        : String(process.platform)
  let osVersion = 'unknown'
  if (platform === 'darwin') {
    const r = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' })
    if (r.status === 0) osVersion = (r.stdout ?? '').trim() || 'unknown'
  } else if (platform === 'linux') {
    try {
      const m = readFileSync('/etc/os-release', 'utf8').match(/^VERSION_ID="?([^"\n]+)/m)
      osVersion = m?.[1] ?? 'unknown'
    } catch {
      /* unknown */
    }
  }
  let hostname = 'unknown'
  const h = spawnSync('hostname', ['-s'], { encoding: 'utf8' })
  if (h.status === 0 && (h.stdout ?? '').trim()) hostname = h.stdout.trim()
  let user = env.USER?.trim() ?? ''
  if (!user) {
    const r = spawnSync('id', ['-un'], { encoding: 'utf8' })
    user = (r.stdout ?? '').trim() || 'unknown'
  }
  const d = new Date()
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return { platform, osVersion, user, hostname, today }
}

/**
 * Compose the merged system prompt for a peer that carries a doctrine and write
 * it to a per-identity file, returning its path (for --system-prompt-file /
 * model_instructions_file).
 *
 * Канал A, all four layers (docs/Сборка системного промпта): 1 YAML facts +
 * 2 IAPEER.md (global+local) + 3 normalized registry + 4 every other <DOMAIN>.md
 * (global+local). FS discovery is delegated to gatherPromptInput; composeSystem
 * Prompt lays out the bytes. Layers 3+4 add nothing when there are no peers and
 * no extra domains, so the output stays golden-identical for a bare doctrine.
 *
 * BARE-SESSION GATE (unchanged): a peer WITHOUT a local <cwd>/.iapeer/IAPEER.md
 * doctrine → undefined (a throwaway test peer launches bare). The local doctrine
 * is what marks "this is a configured peer" (contract: role lives in that file).
 */
function composePeerPrompt(
  peer: PeerRecord,
  cwd: string,
  identity: string,
  cfg: LifecycleConfig,
  env: NodeJS.ProcessEnv,
  peers: PublicPeerSummary[],
): string | undefined {
  const peerDoctrinePath = join(cwd, '.iapeer', 'IAPEER.md')
  if (!existsSync(peerDoctrinePath)) return undefined
  const facts = gatherSystemFacts(env)
  // `peers` is the registry already read for findPeer (wake path) — passed through
  // so gatherPromptInput does NOT read+parse peers-profiles.json a second time on
  // this hot launch path (and the corrupt-registry failure stays at that one read).
  const input = gatherPromptInput({
    personality: peer.personality,
    description: peer.description,
    cwd,
    ...facts,
    env,
    peers,
  })
  const prompt = composeSystemPrompt(input)
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  const file = join(cfg.stateDir, `${identity}.system-prompt.md`)
  writeFileSync(file, prompt, { mode: 0o600 })
  return file
}

/**
 * C2 — compose the first message delivered to a FRESH-woken session: the peer's
 * initial_prompt (launch-seed, contract ЖЦ §initial_prompt) followed by the routed
 * `task` (the IAP envelope), so the agent sees the opening directive THEN the message
 * it must reply to (with its from-*). On resume (fresh=false) or with no seed → just
 * the task. The seed is read from the local profile best-effort: a profile read error
 * yields no seed and never blocks the wake (the seed is optional).
 */
export function composeFirstMessage(cwd: string, task: string, fresh: boolean, suppressInitialPrompt = false): string {
  // Envelope-compaction F: the boot first-message enters an LLM context (wake
  // targets are agent runtimes by construction — launchd-held bridges are never
  // woken, H4), so the routed WIRE envelope is rendered into the compact
  // agent-facing presentation here — the boot-side twin of deliverWarm's render.
  // fail-open inside the renderer (non-envelope/empty task passes through as-is).
  const presented = task ? renderEnvelopeForAgent(task) : task
  if (!fresh || suppressInitialPrompt) return presented
  let seed: string | undefined
  try {
    seed = readPeerProfile(cwd)?.initial_prompt
  } catch {
    /* invalid/absent profile → no seed */
  }
  if (!seed) return presented
  // seed + the routed message (both delivered, seed first). When there is NO incoming
  // message (an eager /new re-launch, C4b — task is empty), the seed is self-sufficient.
  return presented ? `${seed}\n\n${presented}` : seed
}

// ─────────────────────────────────────────────────────────────────────────────
// wakeOrSpawn — the WakeFn (= performSpawn consolidated, boot+ready inline)
// ─────────────────────────────────────────────────────────────────────────────

export interface WakeArgs {
  /** Web never infers its continuation target by mtime. null means no prior pin. */
  dialogResume?: string | null
  /** Revalidate the selected endpoint INSIDE the lock, before consuming a
   * park or starting a replacement. A supervisor rechecks before RPC. */
  dialogGuard?: () => boolean
  captureClaudeInput?: (input: string) => void
  assessmentResume?: { ref: string; valid: () => boolean }
  workInput?: boolean
  continuityId?: string
  beforeFirstInput?: () => void
  beforeOpencodeInput?: (input: OpencodeInputRef) => void
  confirmFirstInput?: () => boolean
  notifierGuard?: () => boolean
  deliveryOrigin?: DeliveryOrigin
  /** Autonomous core events must not execute the peer's operator-facing launch-seed. */
  suppressInitialPrompt?: boolean
  personality: string
  runtime?: string
  topic?: string
  /** First message delivered to the woken session (the routed envelope). */
  task: string
  resume?: boolean
  /** Explicit "continue THIS work" intent — see resolveWakeMode `continueWork`. */
  continueWork?: boolean
  /** Operator /new: retire the old hosting INSIDE the wake lock, then launch fresh. Not an IAP flag. */
  restart?: boolean
  /** Capability application: replace only a proven-idle, input-fenced hosting, preserving history. */
  reload?: boolean
  /** Exact dialogue for a reload/recovery; unlike ordinary wake, never pick a newer cwd session. */
  reloadResumeRef?: string
  reloadRequestIds?: string[]
  /** Durable continuation must be recorded BEFORE retiring the hosting. A failed write aborts it. */
  beforeReloadRetire?: (resumeRef: string) => void
  /** remove-runtime at a turn boundary: retire the proven-idle hosting and DO NOT relaunch. `afterRetire`
   *  runs INSIDE the wake lock, so no concurrent wake can resurrect the endpoint being removed. */
  retireOnly?: boolean
  afterRetire?: () => Promise<void>
}

export interface WakeResult {
  /** For the Web preflight only; never forward to a presence UI. */
  dialogRoot?: string
  /** Positive refusal before native input, never inferred from an error string. */
  inputStarted?: false
  opencodeInput?: OpencodeInputRef
  inputUncertain?: true
  inputHosting?: string
  status: 'READY' | 'FAILED'
  woke: boolean
  runtime?: Runtime
  process_address?: string
  reason?: string
  /** C1: the wake was refused because the peer carries a durable stop flag (a
   *  deliberate halt, distinct from offline/wake-failure). The sender is told the
   *  peer is stopped, not that delivery failed transiently. */
  stopped?: boolean
  /** Was `task` actually delivered by this wake? true on the launch path (the
   *  task rode as the boot first-message); FALSE on the idempotent live-session
   *  fast path — a CONCURRENT sender's boot won the lock and only ITS envelope
   *  was delivered; this caller's task was NOT. The caller (routeSend) must then
   *  deliver the envelope itself via the live path, or the second sender's
   *  message is silently lost behind a false ok (contract forbids silent loss). */
  taskDelivered?: boolean
  acceptance?: 'pending'
  deliveryId?: string
  pending?: boolean
}

export interface WakeDeps {
  env?: NodeJS.ProcessEnv
  cfg?: LifecycleConfig
}

/**
 * Wake (or, idempotently, reuse) a peer session and deliver `task` as its first
 * message; resolve to READY only after the model has produced its first turn
 * (transcript mtime advances past baseline). Serialized per-identity by
 * withWakeLock. Refuses a launchd-managed peer (H4). Ф2 claude path; codex is a
 * follow-up (the structure generalizes).
 */
/** The first line of a modal screen that carries text — box-drawing borders and separators skipped. */
export function bootModalTitle(content: string): string {
  return content.split('\n').map(l => l.replace(/[\u2500-\u257f]/g, ' ').trim()).find(Boolean) ?? ''
}

export async function wakeOrSpawn(args: WakeArgs, deps: WakeDeps = {}): Promise<WakeResult> {
  const env = deps.env ?? process.env
  const cfg = deps.cfg ?? loadLifecycleConfig(env)

  // Durable wake-decision trace (eventlog.ts): one line per bring-up decision —
  // fresh / resume (with the resolveWakeMode cause) or a refusal (stopped / crash-
  // loop / launchd). This is the direct answer to "why did peer X come up fresh",
  // and the only surviving record of the .idle-reaped marker resolveWakeMode consumes.
  const logWake = (fields: Record<string, string | number | undefined>): void =>
    appendLifecycleEvent(cfg.eventLogDir, { ev: 'wake', personality: args.personality, ...fields }, { env })

  // Heal strays before launching — the sweep-at-spawn-start. This is the SAME
  // H4-guarded superviseTick the daemon timer runs, so both reap entry points
  // (timer + wake) go through one guarded path. Best-effort: never block a wake.
  try {
    superviseTick(cfg, { env })
  } catch {
    /* supervision must never affect this wake's outcome */
  }

  const peersIndex = readPeersIndex({ env })
  const peer = findPeer(peersIndex, args.personality)
  if (!peer) return { status: 'FAILED', woke: false, reason: `unknown peer "${args.personality}"` }

  // H4 — never wake a launchd-managed peer (launchd KeepAlive owns it).
  if (isLaunchdManaged(args.personality, env)) {
    logWake({ runtime: args.runtime, mode: 'refused', cause: 'launchd-managed' })
    return {
      status: 'FAILED',
      woke: false,
      reason: `"${args.personality}" is launchd-managed; the daemon does not wake it (launchd KeepAlive owns its lifecycle)`,
    }
  }

  const runtimeResult = resolveWakeRuntime(args.runtime, peer)
  if (!runtimeResult.ok) return { status: 'FAILED', woke: false, reason: runtimeResult.error.message }
  const runtime = runtimeResult.value

  // Resolve the per-runtime adapter (launch = HOW). getAdapter throws only for an
  // unregistered runtime (claude/codex/telegram/notifier are all registered);
  // surface that as FAILED rather than letting it escape the wake.
  let adapter
  try {
    adapter = getAdapter(runtime)
  } catch (e) {
    return { status: 'FAILED', woke: false, runtime, reason: e instanceof Error ? e.message : String(e) }
  }

  const identity = buildProcessAddress(runtime, args.personality)
  const sock = buildSocketPath(runtime, args.personality, cfg.sockDir)
  const cwd = peer.cwd

  // C1 — durable stopped flag: a DELIBERATELY stopped peer is NOT woken (contract
  // ЖЦ §stop, Демон §stopped). Unlike idle-reap (temporary), `stop` is an operator
  // halt: refuse with stopped:true so the sender gets an explicit "stopped" error,
  // not a generic "offline" — and no message is queued. `start` clears the flag.
  if (isStopped(cfg, identity) && !args.restart) {
    logWake({ identity, runtime, mode: 'refused', cause: 'stopped' })
    return {
      status: 'FAILED',
      woke: false,
      runtime,
      stopped: true,
      reason: `"${args.personality}" (${runtime}) is stopped and not accepting messages; start it to resume`,
    }
  }

  const runWake = async (): Promise<WakeResult> => {
    if (args.dialogGuard && !args.dialogGuard())
      return { status:'FAILED', woke:false, runtime, reason:'Web route changed while waiting for wake' }
    if (args.assessmentResume && (hostSessionAlive(identity, env) || !hasIdleReaped(cfg, identity) ||
        hasFreshNext(cfg, identity) || hasNewEager(cfg, identity) || hasFailoverFresh(cfg, identity) ||
        isEphemeralPeer(cwd) || !args.assessmentResume.valid()))
      return { status: 'FAILED', woke: false, runtime, reason: 'assessment no longer eligible' }
    let reloadResumeRef = args.assessmentResume?.ref ?? args.reloadResumeRef
    if (args.reloadRequestIds && !pendingReloads(cfg, identity).some(r => args.reloadRequestIds!.includes(r.id))) {
      return { status: 'READY', woke: false, runtime }
    }
    // Re-check the refusal gates INSIDE the lock (audit #3/#11): a `stop` (C1 flag) or a
    // plist install that completed AFTER the pre-lock check but before the lock was
    // acquired must still be honored — else a concurrently stopped / launchd-claimed peer
    // could be spawned live-but-flagged. These re-checks are fail-SAFE (they only add a
    // refusal). A stop racing DURING the spawn is a narrower window the wake-lock does not
    // cover (stop does not take this lock).
    if (isStopped(cfg, identity) && !args.restart) {
      logWake({ identity, runtime, mode: 'refused', cause: 'stopped-mid-wake' })
      return { status: 'FAILED', woke: false, runtime, stopped: true, reason: `"${args.personality}" (${runtime}) is stopped and not accepting messages; start it to resume` }
    }
    if (isLaunchdManaged(args.personality, env)) {
      logWake({ identity, runtime, mode: 'refused', cause: 'launchd-managed-mid-wake' })
      return { status: 'FAILED', woke: false, runtime, reason: `"${args.personality}" became launchd-managed mid-wake; the daemon does not wake it` }
    }
    const transition = readContinuity(cfg, identity)
    const reserved = transition?.phase === 'parked' && (args.workInput || args.restart)
    const continuing = transition?.phase === 'ready' && args.continuityId === transition.id
    if (transition?.phase === 'closing' || (runtime === 'opencode' && !args.restart && ['sending', 'uncertain'].includes(transition?.phase ?? '')) || (transition?.phase === 'parked' && !reserved) ||
        (transition?.phase === 'ready' && !continuing) || (transition?.phase === 'blocked' && !args.restart)) {
      return { status: 'FAILED', woke: false, runtime, reason: 'session reserved for explicit continuity' }
    }
    if (args.reload) {
      const runDir = cfg.supervisorRunDir ?? hostRunDir(env)
      if (!hostDaemonAlive(runDir, identity)) return { status: 'READY', woke: false, runtime }
      if (!hostSessionReady(identity, env, runDir)) return { status: 'FAILED', woke: false, runtime, pending: true, reason: 'waiting for the hosting ready gate' }
      const lease = await fenceHost(runDir, identity)
      try {
        if (!lease.ready.ok || !lease.ready.resumeRef) return { status: 'FAILED', woke: false, runtime, pending: lease.ready.pending, reason: lease.ready.error ?? 'no resumable idle dialogue' }
        reloadResumeRef = lease.ready.resumeRef
        // Recheck stop/H4 after the async fence acquisition. Reload never clears operator intent.
        if (isStopped(cfg, identity) || isLaunchdManaged(args.personality, env)) return { status: 'FAILED', woke: false, runtime, pending: true, reason: 'stop/launchd ownership changed during reload' }
        args.beforeReloadRetire?.(reloadResumeRef)
        const retired = await lease.retire()
        if (!retired.ok) return { status: 'FAILED', woke: false, runtime, reason: retired.error ?? 'reload retirement failed' }
        const deadline = Date.now() + 5000
        while (hostDaemonAlive(runDir, identity) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
        if (hostDaemonAlive(runDir, identity)) return { status: 'FAILED', woke: false, runtime, reason: 'reload hosting teardown timed out' }
        clearHostReady(identity, env, runDir)
      } finally { lease.close() }
      if (args.retireOnly) {
        await args.afterRetire?.()
        return { status: 'READY', woke: false, runtime }
      }
      if (isStopped(cfg, identity) || isLaunchdManaged(args.personality, env)) return { status: 'FAILED', woke: false, runtime, pending: true, reason: 'stop/launchd ownership changed; no reload launch' }
    }
    if (args.restart) {
      if (transition && ['blocked', 'uncertain', 'sending'].includes(transition.phase)) {
        saveContinuity(cfg, { ...transition, phase: 'cancelled' })
      }
      // /new is a replacement, not a wake of an existing host. SIGTERM is asynchronous: without
      // awaiting teardown the fast path below can reuse the dying hosting and report a false READY.
      // Serialize teardown AND bring-up with other wakes; a timeout fails loud, never reuses it.
      clearStopped(cfg, identity)
      clearIdleReaped(cfg, identity)
      clearNewEager(cfg, identity)
      removeSessionState(cfg, identity)
      const runDir = cfg.supervisorRunDir ?? hostRunDir(env)
      clearHostReady(identity, env, runDir)
      killPtyHost(identity, env, { reason: 'new' }, runDir)
      const deadline = Date.now() + 5000
      while (hostDaemonAlive(runDir, identity) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
      if (hostDaemonAlive(runDir, identity)) {
        logWake({ identity, runtime, mode: 'refused', cause: 'restart-teardown-timeout' })
        return { status: 'FAILED', woke: false, runtime, reason: 'old hosting did not terminate; fresh restart not performed' }
      }
    }
    // Idempotent fast path inside the lock: a live session wins (a concurrent
    // wake already brought it up) — no second spawn.
    // ALIVE but NOT READY while we hold the wake lock = no bring-up is in flight for it, yet it never
    // reached its ready surface (a hung-before-main process, an abandoned bring-up). Not a session —
    // replace it rather than report READY into a process that will never take input (18.10).
    if (sessionAlive(sock, identity, env) && !hostSessionReady(identity, env)) {
      killPtyHost(identity, env, { reason: 'wake-replace-never-ready' })
      logWake({ identity, runtime, mode: 'replace', cause: 'alive-never-ready' })
      // SIGTERM is asynchronous — wait (bounded) for the host to be gone, so the fast path below does
      // not read the dying process as the live winner.
      for (let i = 0; i < 25 && sessionAlive(sock, identity, env); i++) await new Promise(r => setTimeout(r, 200))
      if (sessionAlive(sock, identity, env)) return { status: 'FAILED', woke: false, runtime, reason: 'never-ready host did not terminate; retry after recovery' }
    }
    if (sessionAlive(sock, identity, env)) {
      writeSessionState(cfg, { identity, runtime, personality: args.personality, cwd, wokeAt: Date.now() }, env)
      // taskDelivered:false — the winning concurrent wake delivered ITS OWN task as
      // the boot first-message; THIS caller's task was not delivered by anything.
      return { status: 'READY', woke: false, runtime, process_address: identity, taskDelivered: false }
    }
    if (!existsSync(cwd)) {
      return { status: 'FAILED', woke: false, runtime, reason: `peer cwd does not exist: ${cwd}` }
    }

    // Crash-loop guard — BEFORE launching: if the peer has died crashLoopMax times
    // within crashLoopWindowSecs, refuse to (re)launch and leave it asleep (a clear
    // FAILED reason, not a silent fresh that re-crashes). A successful wake below
    // trims the ring, so the guard only fires on a genuine tight loop.
    const recentDeaths = countRecentDeaths(cfg, identity, cfg.crashLoopWindowSecs, Date.now())
    if (recentDeaths >= cfg.crashLoopMax) {
      logWake({ identity, runtime, mode: 'refused', cause: 'crash-loop', reason: `${recentDeaths} deaths in ${cfg.crashLoopWindowSecs}s` })
      return {
        status: 'FAILED',
        woke: false,
        runtime,
        reason: `crash-loop guard: ${recentDeaths} deaths in ${cfg.crashLoopWindowSecs}s, leaving asleep`,
      }
    }

    // Resolve resume vs fresh (TARGET redesign resolveWakeMode): the daemon decides
    // by the death cause (.idle-reaped marker) + peer-type/topic. An EXPLICIT resume
    // that finds nothing to resume fails loud. incomingTopic (args.topic) is the
    // executor discriminator.
    // OC14-1 — marker consumption is applied only once the session is actually up (see below): a
    // failed bring-up leaves .idle-reaped / .fresh-next / .new-eager intact for the next attempt.
    const consumeOnUp: Array<() => void> = []
    const migrate = runtime === 'codex' && !reloadResumeRef && hasIdleReaped(cfg,identity) &&
      (args.dialogResume === null || hasLegacySeal(cfg,identity)) &&
      selectedDialog(env,identity,cfg.supervisorRunDir) === undefined
    let migrationFailed = false
    const mode = resolveWakeMode(
      cfg,
      identity,
      cwd,
      args.restart || reserved || continuing ? false : reloadResumeRef ? true : args.resume,
      c => {
        if (migrate) {
          const prior = legacyContinuation(cfg,env,identity,c)
          migrationFailed = !prior
          return prior ? { ok:true, ref:prior.ref } : { ok:false, reason:'unverified legacy Codex parent' }
        }
        const r = reloadResumeRef ? { ok: true, ref: reloadResumeRef } : adapter.resolveResume(c, { personality: args.personality, env, supervisorRunDir: cfg.supervisorRunDir })
        if (args.dialogResume !== undefined && (!args.dialogResume || args.dialogResume !== r.ref))
          return { ok:false, reason:'no matching Web parent' }
        return r.ok && sessionQuarantined(cfg, identity, r.ref)
          ? { ok: false, reason: 'native session quarantined after provider failover; use a fresh session' } : r
      },
      args.topic,
      f => consumeOnUp.push(f),
      args.continueWork || (migrate && args.dialogResume === null),
    )
    // An unavailable parent is not an instruction to start over. Explicit
    // new/park/fresh, a first launch and crash recovery retain their policy.
    if (migrationFailed || (args.dialogResume !== undefined && !mode.resume && mode.cause?.startsWith('idle-reaped-')))
      mode.failReason = 'Web continuation requires proof of the previous Codex parent'
    let parkSubmission: ReturnType<typeof readContinuity>
    const applyConsumed = (holdPark = false): void => {
      if (reserved && transition && !holdPark) {
        try {
          saveContinuity(cfg, { ...(parkSubmission ?? transition), phase: 'delivered', parkedFirstText: undefined, parkedFirstTopic: undefined })
          clearIdleReaped(cfg, identity)
          clearFreshNext(cfg, identity)
          appendLifecycleEvent(cfg.eventLogDir, { ev: 'session-continuity', source: 'self-fresh', identity,
            initiative: transition.initiative ?? 'agent', decision: 'park', result: 'park-consumed', context_tokens: transition.contextTokens ?? 'unknown',
            session_age_ms: transition.sessionAgeMs ?? 'unknown', since_previous_ms: transition.sincePreviousMs ?? 'unknown',
            transition: transition.id, old: transition.old, new: hostSessionToken(identity, env) ?? undefined, action: 'park-consumed' }, { env })
        } catch { /* a successful first input must not be reported as rejected */ }
      }
      for (const f of consumeOnUp.splice(0)) {
        try {
          f()
        } catch {
          /* best-effort marker hygiene — never fails a wake */
        }
      }
    }
    // The bring-up decision is the durable trace — log it BEFORE launch (the decision
    // stands regardless of whether the subsequent launch succeeds). resolveWakeMode has
    // already consumed any .idle-reaped marker, so `cause` is now its only record.
    logWake({
      identity,
      runtime,
      mode: mode.failReason ? 'fail' : mode.resume ? 'resume' : 'fresh',
      cause: reserved || continuing ? 'session-continuity' : mode.cause,
      ...(args.assessmentResume ? { source: 'assessment' } : {}),
      ref: mode.resumeRef,
      reason: mode.failReason,
    })
    if (mode.failReason) return { status: 'FAILED', woke: false, runtime, reason: mode.failReason }
    if (mode.resume && sessionQuarantined(cfg, identity, mode.resumeRef)) {
      // Applies to attach, limit-resume, capability exact-resume and ordinary wakes.
      return { status: 'FAILED', woke: false, runtime, reason: 'native session quarantined after provider failover; start a fresh session with new' }
    }
    if (args.assessmentResume && (!mode.resume || mode.resumeRef !== args.assessmentResume.ref))
      return { status: 'FAILED', woke: false, runtime, reason: 'assessment requires exact resume' }
    const resume = mode.resume
    const resumeRef = mode.resumeRef
    const fresh = !resume

    // Compose the system prompt when the peer carries a doctrine (tui runtimes);
    // a doctrine-less peer (throwaway) → undefined → a bare session.
    const systemPromptFile = adapter.usesDoctrine
      ? composePeerPrompt(peer, cwd, identity, cfg, env, peersIndex.peers.map(publicPeerSummary))
      : undefined

    // Human-approval mode from the LOCAL profile (docs/17): drives the runtime bypass flag +
    // gated permission/approval config in buildArgv. Default yolo. Resolved ONCE — also gates the
    // writable-roots resolution below.
    const approvalMode = peerApprovalMode(cwd)
    // Extra sandbox-writable roots for a GATED CODEX peer (docs/17): under sandbox_mode=workspace-write
    // a write outside the peer cwd (a memory note into the shared vault) is BLOCKED and pops codex's
    // native modal, so the vault is granted at launch. Resolved from the host's memory provider ONLY when
    // it can matter (codex + gated) — a yolo/claude wake never reads it. codex's gated buildArgv consumes
    // it; every other path ignores the field. Fail-open (empty when no memory provider).
    const writableRoots = runtime === 'codex' && approvalMode === 'gated' ? resolveMemoryWritableRoots(env) : undefined

    // Hand the fully-resolved spec to the launch primitive (HOW). lifecycle has
    // made every WHEN/HOW-MANY decision (lock, registry, H4, runtime, resume).
    const spec: LaunchSpec = {
      personality: args.personality,
      runtime,
      cwd,
      identity,
      socketPath: sock,
      systemPromptFile,
      resume, // RESOLVED resume/fresh (C3a), not the raw caller flag
      resumeRef,
      ...(resumeRef ? { exactResume: true } : {}),
      extraArgs: [],
      // Carry the peer's nature so the launch primitive can enforce an adapter's
      // intelligence gate (telegram requires natural). From the registry record.
      intelligence: peer.intelligence,
      approvalMode,
      ...(writableRoots && writableRoots.length > 0 ? { writableRoots } : {}),
    }
    const launchCfg: LaunchConfig = {
      claudeBin: cfg.claudeBin,
      codexBin: cfg.codexBin,
      ...(cfg.opencodeBin ? { opencodeBin: cfg.opencodeBin } : {}),
      sockDir: cfg.sockDir,
      bootDeadlineSecs: cfg.bootDeadlineSecs,
      ...(cfg.bootModalSecs !== undefined ? { bootModalSecs: cfg.bootModalSecs } : {}),
      readyGateSecs: cfg.readyGateSecs,
      logDir: cfg.logDir,
      // Exit-cause log → next to lifecycle.log (~/.iapeer/logs/iapeer), where the
      // investigator already looks: a self-death now leaves `exits.log` with the
      // status/signal the daemon's post-factum reaped-gone could never recover.
      exitLogDir: cfg.eventLogDir,
      pluginTrustConfigPath: join(cfg.stateDir, 'codex-plugin-trust.json'),
      beforeFirstInput: args.beforeFirstInput,
      beforeOpencodeInput: args.beforeOpencodeInput,
      confirmFirstInput: args.confirmFirstInput,
      notifierGuard: args.notifierGuard,
      deliveryOrigin: args.deliveryOrigin,
      env,
    }
    // C2 — initial_prompt (launch-seed): on a FRESH wake, seed the first turn with
    // the peer's initial_prompt BEFORE the routed message — the agent sees the
    // opening directive, then the IAP message (with its from-* to reply to). NOT on
    // resume (a resumed session already holds its context). Best-effort read: a
    // profile read hiccup must never block the wake (the seed is optional).
    const firstMessage = continuing ? args.task : composeFirstMessage(cwd, args.task, fresh, args.suppressInitialPrompt || (reserved && !args.restart))
    // A damaged reload request must not block an ordinary wake: the launch reads the current surfaces
    // anyway; the request simply stays pending and visible in `capability list` / lifecycle.log.
    let capabilitySnapshot: ReturnType<typeof pendingReloads> = []
    try { capabilitySnapshot = pendingReloads(cfg, identity) } catch (e) {
      appendLifecycleEvent(cfg.eventLogDir, { ev: 'capability-reload-error', identity, error: e instanceof Error ? e.message : String(e) }, { env })
    }
    if (reloadResumeRef && (isStopped(cfg, identity) || isLaunchdManaged(args.personality, env))) return { status: 'FAILED', woke: false, runtime, pending: true, reason: 'stop/launchd ownership changed before reload launch' }
    // What this launch reads, taken BEFORE the process reads it: a write landing after this point
    // differs from the baseline and is applied at the next turn boundary (capability/surfaces.ts).
    let surfaces: string | undefined
    try { surfaces = surfaceFingerprint(runtime, cwd, args.personality, env) } catch { /* no baseline → adopted on the next tick */ }
    if (runtime === 'opencode' && reserved && transition && !args.restart && firstMessage.trim()) {
      launchCfg.beforeOpencodeInput = input => {
        const next = { ...transition, phase: 'sending' as const, newHosting: hostSessionToken(identity, env) ?? undefined,
          submittedAt: Date.now(), opencodeInput: input, parkedFirstText: firstMessage, parkedFirstTopic: args.topic }
        saveContinuity(cfg, next)
        parkSubmission = next
      }
    }
    if (runtime === 'claude') args.captureClaudeInput?.(firstMessage)
    const result = await launch(spec, adapter, firstMessage, launchCfg)
    if (reloadResumeRef && isStopped(cfg, identity) && !isLaunchdManaged(args.personality, env)) {
      killPtyHost(identity, env, { reason: 'stop-during-capability-reload' }, cfg.supervisorRunDir ?? hostRunDir(env))
      return { status: 'FAILED', woke: false, runtime, stopped: true, pending: true, reason: 'operator stopped the endpoint during reload launch' }
    }
    if (result.status === 'FAILED' && result.bootModal) {
      // The DURABLE fact every wake path shares (daemon route, CLI `iapeer send`, notifier): the daemon's
      // boot-modal watch tails this line into the owner board + the operator alert (daemon/bootalert.ts).
      // A wake in a short-lived CLI process could not deliver an alert itself before exiting.
      appendLifecycleEvent(cfg.eventLogDir, {
        ev: 'boot-modal',
        identity,
        personality: args.personality,
        runtime,
        title: bootModalTitle(result.bootModal.content).slice(0, 200),
        option1: result.bootModal.option1.slice(0, 120),
        content: result.bootModal.content.slice(-2000),
      }, { env })
    }
    if (result.status === 'FAILED') {
      // enroll-on-FAILED (0.2.57): launch can return FAILED on a ready-gate false-negative
      // (model-did-not-process-task) while the tmux session + its process actually SURVIVE —
      // observed live. Since 0.2.55 removed the self-TTL, such a remnant
      // would be an UNBOUNDED orphan: no .session → invisible to superviseTick's idle-reap,
      // and no wall-clock backstop. If the session is in fact ALIVE, enroll it so the
      // activity-aware idle-reap stays the UNIVERSAL bound (a genuinely wedged session is
      // idle-reaped after idleSecs; a false-negative-but-working one keeps working and is
      // reaped only when truly idle, and its next message reaches it via the has-session fast
      // path above). We do NOT flip to READY — the wake DID fail its ready-gate, the caller
      // must still hear FAILED; we only make the live remnant supervised. Best-effort: a write
      // hiccup must not mask the original FAILED reason.
      if (sessionAlive(sock, identity, env)) {
        // A failed OpenCode park boot before its native checkpoint has not
        // consumed the reservation. Its unready remnant must not accept input.
        applyConsumed(runtime === 'opencode' && !!reserved && !args.restart)
        try {
          writeSessionState(cfg, { identity, runtime, personality: args.personality, cwd, wokeAt: Date.now() }, env)
        } catch { /* keep the original FAILED reason — enroll is best-effort */ }
      } else {
        // В14 — the launch FAILED and left NO live remnant → a genuine boot-crash (broken binary /
        // doctrine, process died before READY). It writes NO .session, so superviseTick never sees it
        // and never records the death → countRecentDeaths stays 0 and the crash-loop guard NEVER fires.
        // Every next message / ephemeral-drain then re-runs the doomed launch (up to bootDeadline each)
        // forever. Count the fault here so the guard bounds the loop after crashLoopMax in the window.
        // (No claim needed — there is no .session for a concurrent pass to race on.)
        recordDeath(cfg, identity, Date.now())
      }
      return { status: 'FAILED', woke: false, runtime, reason: result.reason, inputStarted: result.inputStarted }
    }
    const parkUnknown = !!parkSubmission && !!result.inputUncertain
    if (parkUnknown) {
      // The exact native ref already resides durably in sending. Uncertain is
      // still owned by reconciliation, never another boot/submit.
      try { saveContinuity(cfg, { ...parkSubmission!, phase: 'uncertain' }) } catch { /* sending remains durable */ }
    }
    applyConsumed(parkUnknown)
    completeReloads(cfg, capabilitySnapshot)
    if (surfaces) {
      try { writeSurfaceBaseline(cfg, identity, surfaces) } catch (e) {
        appendLifecycleEvent(cfg.eventLogDir, { ev: 'capability-reload-error', identity, error: `surface baseline: ${e instanceof Error ? e.message : String(e)}` }, { env })
      }
    }
    // The session is up and the message delivered. Recording supervise-state must not
    // turn a successful wake into a failure (audit #18): log loudly rather than throw
    // past a live spawn. NB since 0.2.55 (self-TTL removed) the session-state file IS
    // the only thing that enrolls this session into the activity-aware idle-reap — a
    // failed write leaves it UNSUPERVISED with no TTL backstop, hence the loud WARN.
    try {
      writeSessionState(cfg, { identity, runtime, personality: args.personality, cwd, wokeAt: Date.now() }, env)
    } catch (e) {
      process.stderr.write(
        `[iapeer] WARN session-state write failed for ${identity} — session is live but UNSUPERVISED (not enrolled in idle-reap; self-TTL removed): ${e instanceof Error ? e.message : String(e)}\n`,
      )
    }
    // A NEWLY launched session starts UNARMED by definition (no outbound yet) — clear
    // any stray .ephemeral-armed so it can never quiet-reap this session before its
    // reply. ONLY here on the actual launch path, NEVER on the live-session fast path
    // above (a live session may be legitimately armed mid-quiet-window).
    clearEphemeralArmed(cfg, identity)
    // Establish/extend the session's topic SET (executor resume discriminator) and reset the
    // crash-loop ring. A FRESH wake starts a new lineage → drop the old topic set; a RESUME
    // keeps accumulating. The wake's own topic joins the set (no-op if empty). resolveWakeMode
    // already read the OLD set above, so mutating here is safe. Best-effort.
    if (!mode.resume && cfg.assessmentDir && assessmentEnabled(cfg.assessmentDir)) {
      try { saveAssessment(cfg.assessmentDir,'refreshed/'+identity,Date.now()) } catch { /* never fail a wake */ }
    }
    if (!mode.resume) resetTopics(cfg, identity)
    addTopic(cfg, identity, args.topic?.trim() ?? '')
    trimDeaths(cfg, identity, cfg.crashLoopWindowSecs, Date.now())
    return { status: 'READY', woke: true, runtime, process_address: identity, taskDelivered: true,
      ...(args.dialogResume !== undefined && mode.resume ? {dialogRoot:mode.resumeRef} : {}),
      opencodeInput: result.opencodeInput, inputUncertain: result.inputUncertain, inputHosting: parkSubmission?.newHosting,
      ...(result.deliveryId ? { acceptance: result.acceptance, deliveryId: result.deliveryId } : {}) }
  }

  try {
    return await withWakeLock(cfg, identity, runWake)
  } catch (e) {
    // В15 — the wake-lock retry budget (~25s) is shorter than a legitimate boot (bootDeadline +
    // readyGate, up to minutes). A concurrent send to a WAKING peer can exhaust it → proper-lockfile
    // throws ELOCKED, which otherwise escaped through routeSend as a raw protocol error with NO
    // delivery.log line (a hole in the very log that reconstructs a suspected loss). Convert it to a
    // RETRYABLE FAILED: the sender retries, the fast path then finds the now-live session, and routeSend
    // records the outcome. re-resolving each retry = verify-before-act (no false-OK).
    const msg = e instanceof Error ? e.message : String(e)
    if ((e as NodeJS.ErrnoException).code === 'ELOCKED' || /\bELOCKED\b|lock.*already.*held/i.test(msg)) {
      logWake({ identity, runtime, mode: 'refused', cause: 'wake-lock-held' })
      return {
        status: 'FAILED',
        woke: false,
        runtime,
        reason: `"${args.personality}" (${runtime}) wake already in progress (another wake holds the lock) — retry shortly`,
      }
    }
    throw e
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Reap — kill a session (used by idle-reap / supervise; H4-guarded by callers)
// ─────────────────────────────────────────────────────────────────────────────

export function killSession(_sock: string, identity: string, env: NodeJS.ProcessEnv = process.env, reason = 'lifecycle-kill'): void {
  // pty-only: SIGTERM the supervisor daemon — its shutdown kills the PTY-owned tree and removes the
  // sock/pid/serve-spec/markers. Idempotent if the session is already gone. (`_sock` retained for
  // call-site compatibility; no tmux sockets exist.) env sandboxes the run-dir — a test with an
  // injected root must NEVER SIGTERM a real fleet peer's supervisor.
  killPtyHost(identity, env, { reason })
}

// ─────────────────────────────────────────────────────────────────────────────
// superviseTick — the SINGLE H4-guarded reap pass (idle + zombie-gone)
// ─────────────────────────────────────────────────────────────────────────────
//
// Walks only daemon-owned sessions (those wakeOrSpawn recorded a .session for —
// a launchd peer never has one). For each candidate the launchd-plist check is
// FIRST: a launchd-managed peer is skipped untouched (H4 — the daemon is
// read-only for it; reaping it would fight launchd KeepAlive on the live fleet).
// In this consolidation the idle-reap and the zombie-sweep are ONE guarded path,
// so no reap can bypass H4. Called by the daemon's supervise timer AND at the
// start of every wakeOrSpawn (heal strays before launching).

export const OPERATOR_HALT_REASON = 'live session carried .stopped — operator halt enforced (stop-vs-wake race)'

export interface SuperviseOutcome {
  identity: string
  action: 'reaped-idle' | 'reaped-gone' | 'reaped-ephemeral' | 'skipped-launchd' | 'skipped-stopped' | 'alive' | 'needs-eager-fresh' | 'skipped-error'
  reason?: string
  /** For 'needs-eager-fresh': the peer to EAGERLY re-launch fresh (its session died
   *  carrying a .new-eager mark). The daemon timer drives the async relaunch.
   *  Also set on 'reaped-ephemeral' — the M3 queue-drain hook needs the peer to
   *  wake fresh for the next queued task. */
  personality?: string
  runtime?: Runtime
}

export interface SuperviseDeps {
  beforeSleep?: (s: SessionState, idleFrom: number, reap: () => SuperviseOutcome) => boolean
  env?: NodeJS.ProcessEnv
  nowMs?: number
  /** IDLE-proxy seam (default: the runtime adapter's `lastTurnMtime` = content-ts of the last meaningful
   *  transcript entry). This is the RELIABLE idle signal — NOT the transcript FILE mtime (re-saved at
   *  idle) and NOT the pane-log mtime (a statusline re-render ticks it at idle); both falsely keep an
   *  idle session young. Tests inject a controlled value to exercise the idle/quiet age hermetically. */
  lastTurnMtime?: (runtime: string, cwd: string, personality?: string) => number | null
  /** В58 — child workflow/subagent activity seam (default: the adapter's childActivityMtime). Folded into
   *  the idle proxy so a peer driving a long workflow (no turns of its own) is not reaped mid-work. */
  childActivityMtime?: (runtime: string, cwd: string) => number | null
  /** Liveness seam (default: the real `sessionAlive` = pty-host pid-file check). Tests inject a fixed
   *  verdict so the idle path is exercised hermetically — no live pty session needed. */
  sessionAlive?: (sock: string, identity: string) => boolean
  /** Readiness seam (default: launch's ready marker for THIS hosting; with only sessionAlive injected,
   *  ready ≡ alive). */
  sessionReady?: (identity: string) => boolean
  /** Reap seam (default: the real `killSession` = SIGTERM the supervisor daemon). Tests inject a no-op
   *  so exercising the reap path NEVER SIGTERMs a real process — the destructive-kill isolation guard. */
  killSession?: (sock: string, identity: string) => void
}

/** Resolved per-tick context threaded into superviseOnePeer (deps already defaulted by superviseTick). */
interface SuperviseCtx {
  beforeSleep?: SuperviseDeps['beforeSleep']
  cfg: LifecycleConfig
  env: NodeJS.ProcessEnv
  nowMs: number
  lastTurnMt: (runtime: string, cwd: string, personality?: string) => number | null
  childActivityMt: (runtime: string, cwd: string) => number | null
  isAlive: (sock: string, identity: string) => boolean
  /** Has THIS hosting reached its runtime's ready surface (launch's ready marker)? */
  isReady: (identity: string) => boolean
  kill: (sock: string, identity: string, reason: string) => void
  verbose: boolean
  trace: (fields: Record<string, string | number | undefined>) => void
}

/**
 * Evaluate ONE daemon-owned session and take its at-most-one reap action, returning the outcome.
 * Extracted from superviseTick so a throw on a SINGLE peer can be ISOLATED by the caller: a malformed
 * peer-state must never abort the whole sweep (that is the silent fleet-wide reap-outage class — one bad
 * peer and NO peer gets reaped, the error swallowed by the daemon's supervise-tick catch). Every branch
 * returns exactly one outcome; the trace side-effects mirror the prior inline behaviour.
 */
function superviseOnePeer(s: SessionState, ctx: SuperviseCtx): SuperviseOutcome {
  const { cfg, env, nowMs, lastTurnMt, childActivityMt, isAlive, isReady, kill, verbose, trace } = ctx
  // H4 — FIRST, before any reap. A launchd-managed peer is read-only: never wake,
  // never kill, never sweep its PROCESS. Its stale `.session` however is the
  // DAEMON'S own supervisory record (written back when the peer was daemon-owned),
  // not the peer's — a peer that moved under launchd would otherwise re-enter this
  // skip on every tick forever (follow-up 09.06: latent garbage, not a delivery
  // bug). Drop the record once; if the plist is ever removed again, the next wake
  // recreates it.
  if (isLaunchdManaged(s.personality, env)) {
    removeSessionState(cfg, s.identity)
    if (verbose) trace({ identity: s.identity, action: 'skipped-launchd', outcome: 'read-only-h4-stale-state-dropped' })
    return { identity: s.identity, action: 'skipped-launchd', reason: 'launchd-managed; stale daemon .session dropped' }
  }
  const sock = buildSocketPath(s.runtime, s.personality, cfg.sockDir)
  if (!isAlive(sock, s.identity)) {
    // A DELIBERATE stop is not a death: the stop verb parks clean
    // (.stopped + .idle-reaped) and kills the session itself. Catch-up branch for
    // a stop that raced this tick (or a pre-fix stop): drop the state quietly —
    // no crash-loop entry, no death class — and ensure the clean-park marker so
    // the post-`start` wake RESUMES (stop→start must survive ≥ idle-reap).
    if (isStopped(cfg, s.identity)) {
      removeSessionState(cfg, s.identity)
      clearEphemeralArmed(cfg, s.identity)
      setIdleReaped(cfg, s.identity) // idempotent with the stop verb's own park
      trace({ identity: s.identity, action: 'skipped-stopped', outcome: 'resume-on-start' })
      return { identity: s.identity, action: 'skipped-stopped', reason: 'deliberate stop — parked clean, resumes on start' }
    }
    // A dead session: record a death for crash-loop accounting, then branch on the
    // .new-eager mark. This death was NOT daemon-initiated (the daemon only initiates
    // the idle-reap below) → it died on its own → do NOT write .idle-reaped here.
    // ATOMIC CLAIM (В16): a concurrent supervise pass (daemon timer + a CLI-process
    // wakeOrSpawn prelude) must not BOTH recordDeath — two deaths for one real death can
    // trip the crash-loop guard prematurely. The rename-claim makes recordDeath + eager
    // happen exactly once; the loser reports a benign concurrently-reaped outcome.
    if (!claimDeadSession(cfg, s.identity)) {
      return { identity: s.identity, action: 'reaped-gone', reason: 'concurrently reaped by another supervise pass' }
    }
    const continuity = readContinuity(cfg, s.identity)
    if (!continuity || !['closing', 'parked', 'ready'].includes(continuity.phase)) recordDeath(cfg, s.identity, nowMs)
    rmSync(`${sessionStatePath(cfg, s.identity)}.reaping`, { force: true }) // claim token consumed
    // The .ephemeral-armed mark belongs to THIS (now dead) session — it armed on its
    // outbound reply. Clear it with the session, so a successor session can never be
    // quiet-reaped on a stale mark before answering its own task. No-op otherwise.
    clearEphemeralArmed(cfg, s.identity)
    // A session that died carrying a .new-eager mark is an owner /new: re-launch
    // EAGERLY as fresh (not lazily on the next message). The mark is LEFT for the
    // eager relaunch (processEagerRelaunches) to consume; the daemon timer drives it.
    if (hasNewEager(cfg, s.identity)) {
      trace({ identity: s.identity, action: 'needs-eager-fresh', reason: '/new eager mark', outcome: 'eager-fresh' })
      return {
        identity: s.identity,
        action: 'needs-eager-fresh',
        reason: '/new eager mark — eager fresh re-launch',
        personality: s.personality,
        runtime: s.runtime,
      }
    }
    // Crash / self-close: NO marker written, NO eager relaunch — the peer stays
    // asleep and wakes FRESH lazily on the next message (resolveWakeMode branch 3a).
    // The death-class tag (classifyGoneSession) makes the two gone-classes
    // distinguishable in lifecycle.log: `session-gone` (pane died, server alive →
    // exits.log should have the cause) vs `server-dead` (whole tmux server died →
    // exits.log structurally empty; this line is the only durable trace).
    const gone = classifyGoneSession(sock)
    trace({ identity: s.identity, action: 'reaped-gone', death: gone.death, reason: gone.reason, outcome: 'fresh-next-msg' })
    return { identity: s.identity, action: 'reaped-gone', reason: gone.reason }
  }
  // В17 — a LIVE session carrying the .stopped flag is an illegitimate state: `stop` takes no wake-lock,
  // so a stop that raced an in-flight wake killed the pre-pidfile session as a no-op and the wake then
  // drove a NEW session to READY → alive + .stopped. The live path (routeSend) does not re-check
  // .stopped, so this peer keeps accepting messages until idle-reap (up to 1h) — the operator halt
  // silently failed. Reap it now (catch-up for the window the wake-lock cannot cover). H4 is already
  // cleared above; no legitimate alive+stopped state exists. Park like the stop verb (.idle-reaped is
  // idempotent with it) — .stopped keeps the peer down until `start`, .idle-reaped makes it resume-clean.
  if (isStopped(cfg, s.identity)) {
    kill(sock, s.identity, 'supervise-stop-enforced')
    setIdleReaped(cfg, s.identity)
    clearEphemeralArmed(cfg, s.identity)
    removeSessionState(cfg, s.identity)
    trace({ identity: s.identity, action: 'reaped-idle', reason: 'alive-but-stopped', outcome: 'operator-halt-enforced' })
    return { identity: s.identity, action: 'reaped-idle', reason: OPERATOR_HALT_REASON }
  }
  if (readContinuity(cfg, s.identity)?.phase === 'closing') return { identity: s.identity, action: 'alive', reason: 'continuity retirement in progress' }
  // NEVER-READY (incident 18.10): a process that never reached its runtime's ready surface well past
  // the boot + ready-gate deadlines is not a session — a codex hung before main lived 35 min under a
  // healthy supervisor. Launch now tears such a host down itself; this is the backstop for a bring-up
  // the launcher could not finish (daemon restarted mid-boot, a launcher crash). Reaped as a FAULT
  // (recordDeath → the crash-loop guard bounds a boot that keeps hanging); its ledger entries then
  // orphan and are redelivered to the next session.
  const boundMs = (cfg.bootDeadlineSecs + cfg.readyGateSecs + 60) * 1000
  if (!isReady(s.identity) && nowMs - s.wokeAt > boundMs) {
    kill(sock, s.identity, 'supervise-never-ready')
    recordDeath(cfg, s.identity, nowMs)
    removeSessionState(cfg, s.identity)
    trace({ identity: s.identity, action: 'reaped-gone', reason: 'never-ready', age: `${Math.floor((nowMs - s.wokeAt) / 1000)}s`, outcome: 'fresh-next-msg' })
    return { identity: s.identity, action: 'reaped-gone', reason: 'alive but never reached its ready surface' }
  }
  // Idle accounting via the LAST MEANINGFUL TRANSCRIPT ENTRY's content-timestamp (adapter.lastTurnMtime)
  // — the only RELIABLE idle signal. The two raw mtimes both report FALSE freshness for an idle session:
  //   • pane-log mtime — a statusline / footer re-render writes pty bytes at idle (the clock/usage/ctx%
  //     redraw + Claude Code's own update-check/token-counter), so the pane-log ticks at the prompt. The
  //     0.4.16 invariant "the pane-log goes quiet ONLY at the prompt" was broken by the statusline.
  //   • transcript FILE mtime — a live claude session RE-SAVES its .jsonl without appending a new entry,
  //     so the file is fresh while the last real turn was hours ago (the 0.4.16 re-touch).
  // Both made real peers live idle 3-5h UNREAPED (incident 23.06: perplex/mrwriter/doc). The transcript
  // ENTRY stream only advances on actual turn activity, so the last timestamped entry is the true last
  // turn. The launch ready-gate keeps newestActivityMtime (file-mtime advance = "a turn produced
  // output"). FLOORED at wokeAt: a freshly-woken session that produced no turn yet (lastTurn from a PRIOR
  // session is old) must not be reaped out from under an attaching op — max(lastTurn, wokeAt) reaps it
  // idleSecs after the wake, never before. null lastTurn (unreadable / churned out of the tail) → wokeAt
  // governs (an old wokeAt = woken-long-ago = idle → reaped; a recent wokeAt = just-woken → protected).
  const ephemeral = isEphemeralPeer(s.cwd)
  let lt = 0
  try { lt = lastTurnMt(s.runtime, s.cwd, s.personality) ?? 0 } catch { /* unreadable → wokeAt floor */ }
  // В58 — fold in CHILD workflow/subagent activity. A peer driving a long (>1h) workflow makes NO turns
  // of its own, so lt is stale; without this the busy-with-workflow session is idle-reaped mid-work (live
  // incident: iapeer-memory cut mid-audit). A running workflow writes its subagent transcripts
  // continuously → their fresh mtime is genuine activity. Only RAISES the floor (never keeps a truly idle
  // session alive: a finished workflow's files are old).
  let childMt = 0
  try { childMt = childActivityMt(s.runtime, s.cwd) ?? 0 } catch { /* no subagent layout → ignored */ }
  // В7 — fold in the last CONFIRMED live delivery. A message delivered just as the session crosses
  // idleSecs (codex acks BEFORE it writes the turn record) would otherwise be reaped out from under the
  // just-delivered message before lt catches up — a silent loss behind ok:true. lastDelivered only ever
  // RAISES the floor (a delivery is activity), so it can never keep a genuinely idle session alive.
  if (cfg.assessmentDir && assessmentEnabled(cfg.assessmentDir)) {
    const service = readAssessment<{ hosting:string; until:number; from:number }>(cfg.assessmentDir,'idle/'+s.identity)
    if (service && service.hosting === hostSessionToken(s.identity,env,cfg.supervisorRunDir) && lt <= service.until)
      lt = service.from
  }
  const mt = Math.max(lt, s.wokeAt, childMt, readLastDelivered(cfg, s.identity))
  const ageSecs = Math.floor((nowMs - mt) / 1000)
  // wake_policy:ephemeral M2 — die-after-reply: an ARMED ephemeral session (the
  // daemon routed its outbound reply) is reaped after a QUIET window, checked
  // BEFORE the idle branch (quiet ≪ idle). Quiet = the pane-log silent for
  // ephemeralQuietSecs (the reliable render signal above) — a still-rendering turn
  // keeps it fresh, so the worker finishes its turn first; post-reply housekeeping
  // (operative-note writes) also advances it.
  // NOT armed (still mid-task) → the ordinary idle bound below is its only reaper.
  // Deliberate, policy-driven death: NO .idle-reaped (an ephemeral peer never resumes)
  // and NO recordDeath (the crash-loop ring counts faults, not policy reaps).
  // A native Web worker owes no send_to_peer. Arm on its own witnessed
  // task_complete, and veto unrelated outbound/self-done arms until then.
  const webDone = ephemeral && s.runtime === 'codex' && cfg.supervisorRunDir
    ? ephemeralDialogDone(cfg.supervisorRunDir, s.personality) : undefined
  if (webDone && !hasEphemeralArmed(cfg, s.identity)) setEphemeralArmed(cfg, s.identity)
  if (ephemeral && webDone !== false && hasEphemeralArmed(cfg, s.identity) && ageSecs > cfg.ephemeralQuietSecs) {
    kill(sock, s.identity, 'supervise-ephemeral-done')
    clearEphemeralArmed(cfg, s.identity)
    removeSessionState(cfg, s.identity)
    trace({ identity: s.identity, action: 'reaped-ephemeral', age: `${ageSecs}s`, outcome: 'ephemeral-done' })
    return {
      identity: s.identity,
      action: 'reaped-ephemeral',
      reason: `armed, quiet ${ageSecs}s`,
      personality: s.personality,
      runtime: s.runtime,
    }
  }
  // UNARMED ephemeral idle bound (live case): a worker that ended
  // SILENTLY (no final outbound → never armed; or its arm was lost to a CLI/
  // daemon-restart window) used to wait out the FULL generic idleSecs (1 h) —
  // and the M3 serial drain waits for the session's death, so ONE silent worker
  // stalled its whole conveyor. This bound is the defense-in-depth backstop:
  // ≫ the legitimate silent-tool case (sleep-180), ≪ idleSecs. The ШТАТНЫЙ
  // silent-finish path is `iapeer self-done` (arm without waking anyone —
  // the invariant «нет пустых пробуждений» stays intact); this branch only
  // bounds the damage when a worker does neither. Policy reap: NO .idle-reaped
  // (ephemeral never resumes), NO recordDeath (the ring counts faults). The pane-log
  // fold-in above also covers this branch: a STILL-WORKING unarmed worker (a silent
  // tool, no reply yet) keeps the pane-log fresh via the TUI render, so it is no longer
  // reaped mid-task — only a genuinely idle/wedged unarmed session crosses this bound.
  if (ephemeral && ageSecs > cfg.ephemeralUnarmedIdleSecs) {
    kill(sock, s.identity, 'supervise-ephemeral-unarmed')
    clearEphemeralArmed(cfg, s.identity)
    removeSessionState(cfg, s.identity)
    trace({ identity: s.identity, action: 'reaped-ephemeral', age: `${ageSecs}s`, outcome: 'ephemeral-unarmed-bound' })
    return {
      identity: s.identity,
      action: 'reaped-ephemeral',
      reason: `unarmed idle ${ageSecs}s (silent-finish backstop; штатный путь — iapeer self-done)`,
      personality: s.personality,
      runtime: s.runtime,
    }
  }
  if (ageSecs > cfg.idleSecs) {
    // An in-flight claim must not lose the selected parent between the
    // last age sample and the native RPC. Operator stop is checked earlier.
    if (s.runtime === 'codex' && cfg.supervisorRunDir && hasPendingDialog(cfg.supervisorRunDir,s.personality))
      return { identity: s.identity, action:'alive', reason:'native dialog acceptance pending' }
    // LIMIT HOLD (docs/19 §9) — a session stopped by an exhausted model limit that STATED its reset is
    // not idle, it is waiting: keep it (warm context; the runtime's own continuation gets to fire) until
    // the reset + grace. Bounded in limitpark.ts; past the bound the reap proceeds and the limit-resume
    // nudge wakes it (an idle reap is resume-eligible) — either way the turn is not lost.
    const held = limitHoldActive(cfg, s.identity, nowMs)
    if (held) {
      // Traced ONCE per park (the tick runs every minute; a 3 h hold would flood lifecycle.log).
      const key = `${s.identity}@${held.eventAtMs}`
      if (verbose || !limitHoldTraced.has(key)) trace({ identity: s.identity, action: 'alive', age: `${ageSecs}s`, outcome: 'limit-hold', resets: new Date(held.resetsAtMs).toISOString() })
      limitHoldTraced.add(key)
      return { identity: s.identity, action: 'alive', reason: `limit hold until ${new Date(held.resetsAtMs).toISOString()}` }
    }
    if (!ephemeral && assessmentEnabled(cfg.assessmentDir)) {
      // Synchronous heal-at-wake must not race the daemon's async before-sleep
      // pass. The continuation recomputes all safety gates and idle evidence.
      if (ctx.beforeSleep?.(s, Math.floor(mt), () => superviseOnePeer(s,
          { ...ctx, nowMs: Date.now(), beforeSleep: () => false })) ?? true)
        return { identity: s.identity, action: 'alive', reason: 'awaiting daemon idle decision' }
      if (activeFor(cfg, s.identity)) return { identity: s.identity, action: 'alive', reason: 'assessment in progress' }
    }
    // THE ONLY place .idle-reaped is written: this is the one death the daemon
    // INITIATES. Its presence on the next wake = the session was parked cleanly =
    // RESUME-eligible (resolveWakeMode branch 3b). A crash/self-close (the dead
    // branch above) never writes it → that wakes FRESH (branch 3a).
    kill(sock, s.identity, 'supervise-idle')
    setIdleReaped(cfg, s.identity)
    removeSessionState(cfg, s.identity)
    trace({ identity: s.identity, action: 'reaped-idle', age: `${ageSecs}s`, outcome: 'resume-eligible' })
    return { identity: s.identity, action: 'reaped-idle', reason: `idle ${ageSecs}s` }
  }
  // ALIVE and not idle. (pty-only: no tmux server-death canary — a hosted death is recorded by the
  // supervisor's exits.log and classified by classifyGoneSession on the next sweep.)
  if (verbose) trace({ identity: s.identity, action: 'alive', age: `${ageSecs}s` })
  return { identity: s.identity, action: 'alive' }
}

/** Parks whose hold was already traced (process-local; a daemon restart re-traces once — harmless). */
const limitHoldTraced = new Set<string>()

export function superviseTick(cfg: LifecycleConfig, deps: SuperviseDeps = {}): SuperviseOutcome[] {
  const env = deps.env ?? process.env
  // Legacy partial cfgs get a PRIVATE namespace, not the invoking host's fleet.
  const runDir = cfg.supervisorRunDir ?? join(cfg.stateDir, 'supervisor')
  const nowMs = deps.nowMs ?? Date.now()
  const lastTurnMt =
    deps.lastTurnMtime ??
    ((rt: string, c: string, p?: string) => getAdapter(rt as Runtime).lastTurnMtime(c, p ? { personality: p, env, supervisorRunDir: cfg.supervisorRunDir } : undefined))
  const childActivityMt =
    deps.childActivityMtime ?? ((rt: string, c: string) => getAdapter(rt as Runtime).childActivityMtime?.(c) ?? null)
  // Default seams bind the injected env so a sandboxed tick never reads/kills the real fleet.
  const isAlive = deps.sessionAlive ?? ((_sock: string, identity: string) => hostDaemonAlive(runDir, identity))
  // Readiness seam. A test that injects ONLY sessionAlive gets ready ≡ alive (its fixtures predate the
  // marker); production reads launch's ready marker for this very hosting.
  const isReady =
    deps.sessionReady ?? (deps.sessionAlive ? (identity: string) => deps.sessionAlive!('', identity) : (identity: string) => hostSessionReady(identity, env, runDir))
  const kill = deps.killSession ?? ((_sock: string, identity: string, reason: string) => killPtyHost(identity, env, { reason }, runDir))
  const verbose = superviseLogVerbose(env)
  // Pane-log volume ROTATION (launch/cmdlog.ts capPaneLogs): the per-identity pane-log
  // (<logDir>/<identity>.log) is the RAW TUI byte stream pipe-pane/the supervisor
  // append for a session's whole life — it had NO copies-rotation and grew to tens of MB
  // per warm peer AND per always-on router on this host. Copytruncate-rotate it each tick
  // (base kept in place — reader seed + telegram mtime-occupancy intact; last maxBytes
  // snapshotted to <path>.1..N). Threshold/copies from IAPEER_PANELOG_MAX_BYTES /
  // IAPEER_PANELOG_KEEP (defaults 16 MiB × 2). Not H4-gated: log janitoring is orthogonal
  // to lifecycle ownership, so launchd-managed routers' pane-logs are rotated too.
  const paneLogRc = paneLogRotateConfig(env)
  capPaneLogs(cfg.logDir, paneLogRc.maxBytes, paneLogRc.copies)
  // Pane-log volume RETENTION (gcPaneLogs): rotation bounds ONE identity, but the DIRECTORY total
  // is that bound × the fleet — it only grew with peers × runtimes, and the artifacts of dead /
  // removed peers were never reclaimed. Enforce the age retention + the directory BUDGET right
  // after the rotation, on the same tick and the same best-effort contract (knobs:
  // IAPEER_PANELOG_DIR_BUDGET / IAPEER_PANELOG_STALE_DAYS, defaults 512 MiB / 14 d).
  const paneLogGc = gcPaneLogs(cfg.logDir, { ...paneLogGcConfig(env), nowMs })
  // Durable decision trace (eventlog.ts): every reap/death/eager-fresh gets a line
  // so a postmortem can answer "when & how did peer X's prior session end" even
  // after the .idle-reaped / .deaths markers are consumed. alive / skipped-launchd
  // are steady-state non-decisions → logged only under IAPEER_SUPERVISE_LOG_VERBOSE.
  const trace = (fields: Record<string, string | number | undefined>): void =>
    appendLifecycleEvent(cfg.eventLogDir, { ev: 'supervise', ...fields }, { env, nowMs })
  // Retention is silent in steady state (nothing to reclaim); a pass that actually reclaimed —
  // or that could NOT reach the budget even after the backstop — leaves a durable line.
  if (paneLogGc.reapedStale || paneLogGc.droppedCopies || paneLogGc.shrunkBases || paneLogGc.overBudget) {
    trace({
      action: 'panelog-gc',
      stale: paneLogGc.reapedStale,
      copies: paneLogGc.droppedCopies,
      shrunk: paneLogGc.shrunkBases,
      mb_before: Math.round(paneLogGc.bytesBefore / (1024 * 1024)),
      mb_after: Math.round(paneLogGc.bytesAfter / (1024 * 1024)),
      outcome: paneLogGc.overBudget ? 'over-budget-after-gc' : 'within-budget',
    })
  }
  const out: SuperviseOutcome[] = []
  const ctx: SuperviseCtx = { beforeSleep: deps.beforeSleep, cfg, env, nowMs, lastTurnMt, childActivityMt, isAlive, isReady, kill, verbose, trace }
  for (const s of readSessionStates(cfg)) {
    // Per-peer ISOLATION: a throw while evaluating ONE peer must NOT abort the whole sweep — that is
    // the silent fleet-wide reap-outage class (one malformed peer-state and NO peer gets reaped, the
    // error swallowed by the daemon's supervise-tick catch). Catch it, log it loudly to lifecycle.log,
    // and continue to the next peer — the rest of the fleet is still swept.
    try {
      out.push(superviseOnePeer(s, ctx))
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      out.push({ identity: s.identity, action: 'skipped-error', reason })
      trace({ identity: s.identity, action: 'skipped-error', reason, outcome: 'peer-error-isolated' })
    }
  }
  // NEVER-READY hosts with NO `.session` (18.10): the session state is written only AFTER a successful
  // bring-up, so a bring-up that hung and was then abandoned (the launcher died mid-boot, a daemon
  // restart) leaves a live host the loop above never sees — exactly how codex-linus, hung in dyld,
  // stayed ● for 35 min. Walk the run-dir itself. H4: never a launchd-managed peer's host.
  if (!deps.sessionAlive) {
    const known = new Set(out.map(o => o.identity))
    const boundMs = (cfg.bootDeadlineSecs + cfg.readyGateSecs + 60) * 1000
    for (const h of listHostedPeers(env, runDir)) {
      const identity = `${h.runtime}-${h.personality}`
      if (known.has(identity)) continue
      try {
        if (isLaunchdManaged(h.personality, env)) continue
        if (hostSessionReady(identity, env, runDir)) continue
        const started = hostStartedMs(identity, env, runDir)
        if (started === null || nowMs - started <= boundMs) continue
        kill('', identity, 'supervise-never-ready-unsupervised')
        recordDeath(cfg, identity, nowMs)
        trace({ identity, action: 'reaped-gone', reason: 'never-ready-unsupervised', age: `${Math.floor((nowMs - started) / 1000)}s`, outcome: 'fresh-next-msg' })
        out.push({ identity, action: 'reaped-gone', reason: 'unsupervised host never reached its ready surface' })
      } catch {
        /* per-host isolation, like the loop above */
      }
    }
  }
  return out
}

/**
 * Drive the EAGER fresh re-launch for peers superviseTick flagged 'needs-eager-fresh'
 * (their session died carrying a .new-eager mark — an owner /new). Async + best-effort:
 * task='' so the seed (initial_prompt) is self-sufficient (a /new has no incoming message
 * — the agent auto-reports "I'm up" from the seed). The relaunch is FRESH BY CONSTRUCTION:
 * we CONSUME .new-eager here and pass resume:false so wakeOrSpawn's resolveWakeMode takes
 * the folder-launch fresh branch WITHOUT consulting the death-cause markers. The mark is
 * consumed BEFORE the relaunch so a relaunch failure does not loop on the same eager mark
 * (it then fresh-wakes lazily on its next message — branch 3a — never lost). NB: a /new'd
 * peer is expected to carry an initial_prompt; without one the first turn delivers nothing.
 *
 * Runtime is DELIBERATELY NOT pinned to the dead session's runtime: the relaunch passes
 * no runtime so resolveWakeRuntime falls through to the registry default (H5 — registry
 * is the only source of wake-runtime truth). Pinning broke the fleet-switch procedure
 * (`default-runtime <rt>` + `self-fresh`): the peer silently resurrected on the OLD
 * runtime, ignoring the just-flipped default (live incident). A
 * session deliberately living on a non-default runtime has explicit paths back (wake
 * with an explicit runtime); an owner /new returns the peer to its declared default.
 */
export async function processEagerRelaunches(
  cfg: LifecycleConfig,
  outcomes: SuperviseOutcome[],
  deps: WakeDeps & { wakeFn?: (args: WakeArgs, deps: WakeDeps) => Promise<WakeResult>; sessionAliveFn?: (identity: string) => boolean } = {},
): Promise<WakeResult[]> {
  const wake = deps.wakeFn ?? wakeOrSpawn
  const env = deps.env ?? process.env
  const alive = deps.sessionAliveFn ?? ((identity: string) => sessionAlive('', identity, env))
  const results: WakeResult[] = []
  const eager = outcomes.filter(o => o.action === 'needs-eager-fresh' && !!o.personality)
  for (const o of eager) {
    clearNewEager(cfg, o.identity) // consume the eager mark — the relaunch is fresh by construction
    // WHICH endpoint comes back. Two invariants meet here:
    //  • H5 fleet-switch (12.06): a peer whose ONLY session self-freshes after `default-runtime` was
    //    flipped must come back on the NEW default → re-resolve (no runtime pinned).
    //  • Parallel endpoints (18.10): a peer live on several runtimes at once whose NON-default
    //    endpoint self-freshes must get THAT endpoint back — re-resolving woke the default (already
    //    live → no-op) and the claude endpoint of oc-test-nemo lay down.
    // So: pin the dead endpoint's runtime when it is the default, or when the peer keeps another
    // session (live now, or relaunched in this same batch); otherwise it was the peer's only
    // session → re-resolve to the registry default.
    let runtime: string | undefined
    try {
      const rec = findPeer(readPeersIndex({ env }), o.personality!)
      const others = (rec?.runtimes ?? []).filter(rt => rt !== o.runtime)
      const otherAlive = others.some(rt => alive(`${rt}-${o.personality}`))
      const otherInBatch = eager.some(x => x !== o && x.personality === o.personality)
      if (o.runtime && (o.runtime === rec?.runtime || otherAlive || otherInBatch)) runtime = o.runtime
    } catch {
      runtime = undefined // registry unreadable → the H5 default path
    }
    try {
      results.push(
        await wake(
          { personality: o.personality!, ...(runtime ? { runtime } : {}), task: '', resume: false },
          { cfg, env: deps.env },
        ),
      )
    } catch (e) {
      results.push({ status: 'FAILED', woke: false, reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return results
}

/**
 * ORPHANED eager-mark fallback (live incident 03.07, iapeer-memory): the standard eager
 * path runs off superviseTick's `.session` walk — a peer whose session died WITHOUT a
 * `.session` on disk (an unsupervised live session: a lost/never-written state file —
 * the code even warns "live but UNSUPERVISED" on a state-write failure) is INVISIBLE to
 * the tick, so its `.new-eager` was never consumed and the peer lay DOWN until an
 * external stimulus (the owner's attach — which then also resumed the old context).
 * This scan makes the mark a DURABLE contract independent of `.session`: every daemon
 * tick, any `.new-eager` whose identity has NO live session AND NO `.session` (the
 * standard path would have handled that) is relaunched fresh here. Guards: H4
 * (launchd-managed → never touched), a LIVE session (self-fresh mark→kill window, or a
 * concurrent wake that already brought it up — the mark stays; the standard path or the
 * next tick consumes it), and the wake.lock inside wakeOrSpawn serializes against any
 * concurrent message-wake (which itself now consumes the mark via resolveWakeMode 1.5).
 */
export async function processOrphanEagerMarks(
  cfg: LifecycleConfig,
  deps: WakeDeps & { wakeFn?: (args: WakeArgs, deps: WakeDeps) => Promise<WakeResult> } = {},
): Promise<WakeResult[]> {
  const env = deps.env ?? process.env
  const wake = deps.wakeFn ?? wakeOrSpawn
  let entries: string[] = []
  try {
    entries = readdirSync(cfg.stateDir).filter(f => f.endsWith('.new-eager'))
  } catch {
    return [] // no state dir → no marks
  }
  const results: WakeResult[] = []
  for (const f of entries) {
    const identity = f.slice(0, -'.new-eager'.length)
    const addr = parseSessionName(identity)
    if (!addr) continue
    if (isLaunchdManaged(addr.personality, env)) continue // H4 — the daemon never touches launchd-owned peers
    if (existsSync(sessionStatePath(cfg, identity))) continue // standard eager path owns this death
    const sock = buildSocketPath(addr.runtime, addr.personality, cfg.sockDir)
    if (sessionAlive(sock, identity, env)) continue // mark→kill window or already re-launched — leave the mark
    appendLifecycleEvent(
      cfg.eventLogDir,
      { ev: 'supervise', identity, action: 'eager-orphan-fresh', reason: 'orphaned .new-eager (no .session, session dead)', outcome: 'eager-fresh' },
      { env },
    )
    clearNewEager(cfg, identity) // consume — the relaunch below is fresh by construction
    try {
      results.push(await wake({ personality: addr.personality, runtime: addr.runtime, task: '', resume: false }, { cfg, env }))
    } catch (e) {
      results.push({ status: 'FAILED', woke: false, reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return results
}

// ─────────────────────────────────────────────────────────────────────────────
// wake_policy:"ephemeral" M3 — the serial-queue DRAIN. Deliveries to an ephemeral
// target are always ENQUEUED (transport's injected ephemeral seam → queue.ts);
// this is the consumer side: feed the worker ONE task per fresh session.
// Re-export the queue API so consumers (daemon main, tests) reach it through the
// module index.
// ─────────────────────────────────────────────────────────────────────────────

export {
  enqueueEphemeralTask,
  ephemeralQueueDepth,
  ephemeralQueueDir,
  listQueuedIdentities,
  peekEphemeralTask,
  removeEphemeralTask,
  type EphemeralQueueItem,
  type PeekedQueueItem,
} from './queue.ts'

export interface DrainDeps {
  env?: NodeJS.ProcessEnv
  waitDialog?: typeof waitDialog
  dispatchDialog?: typeof dispatchDialog
  /** Injectable wake (tests); default wakeOrSpawn. */
  wakeFn?: (args: WakeArgs, deps: WakeDeps) => Promise<WakeResult>
}

/** Read-only operator/sender projection; no new custody or replay authority. */
export function ephemeralPinnedBarrier(cfg: LifecycleConfig, personality: string): { queueIdentity: string; seq: string; reason: string } | null {
  // A started exact job is no longer a queue file. Its park retains the worker
  // slot even after idle-reap; otherwise later work could overtake it on another runtime.
  const active = listLimitParks(cfg).find(p => p.personality === personality && p.workOrigin && !p.workOrigin.automaticFailover
    && !sessionQuarantined(cfg, p.identity, p.sessionId))
  if (active) return { queueIdentity: active.identity, seq: 'active',
    reason: `held behind pinned task on parked endpoint ${active.identity} (active job)` }
  const next = peekPersonalityTask(cfg, personality, true)
  if (!next || next.item.failoverEligible) return null
  const parked = readLimitPark(cfg, next.identity)
  const stopped = isStopped(cfg, next.identity)
  if (!parked && !stopped) return null
  return { queueIdentity: next.identity, seq: next.item.seq,
    reason: `held behind pinned task on ${parked ? 'parked' : 'stopped'} endpoint ${next.identity} (seq ${next.item.seq})` }
}

export function listEphemeralBarriers(cfg: LifecycleConfig): { recipient: string; status: 'pending'; queueIdentity: string; seq: string; reason: string }[] {
  const personalities = new Set(listQueuedIdentities(cfg).flatMap(id => {
    const p = parseSessionName(id); return p ? [p.personality] : []
  }))
  return [...personalities].flatMap(p => {
    const barrier = ephemeralPinnedBarrier(cfg, p)
    return barrier ? [{ recipient: p, status: 'pending' as const, ...barrier }] : []
  })
}

/**
 * Feed ONE queued task to an ephemeral worker IFF it has no live session:
 * peek → wake FRESH (the task is the boot first-message; resolveWakeMode takes
 * the ephemeral-policy branch) → remove the item ONLY on READY. A FAILED wake
 * LEAVES the item at the head — the next supervise-tick drain retries it (the
 * crash-loop guard bounds a tight failure loop, its refusals land in
 * lifecycle.log). Returns null when there is nothing to do (empty queue, or a
 * session is still live — invariant: ≤1 live session = exactly one task).
 * Serialization: kicks from all endpoint queues take the same personality
 * drain lock. Any live endpoint owns the single worker slot; source seq/custody
 * remains in place until the actual delivery reports READY.
 */
export async function drainEphemeralQueue(
  cfg: LifecycleConfig,
  personality: string,
  runtime: Runtime,
  deps: DrainDeps = {},
): Promise<WakeResult | null> {
  return withWakeLock(cfg, `${personality}.queue-drain`, () => drainEphemeralQueueInner(cfg, personality, runtime, deps))
}

async function drainEphemeralQueueInner(cfg: LifecycleConfig, personality: string, runtime: Runtime, deps: DrainDeps): Promise<WakeResult | null> {
  const env = deps.env ?? process.env
  if (ephemeralPinnedBarrier(cfg, personality)) return null
  const next = peekPersonalityTask(cfg, personality)
  if (!next) return null
  const { identity, item } = next
  if (item.deliveryOrigin?.origin === 'notifier.monitor' || item.deliveryOrigin?.origin === 'notifier.lost_digest') {
    appendLifecycleEvent(cfg.eventLogDir, { ev: 'diagnostic-suppressed', identity, ...deliveryOriginFields(item.deliveryOrigin) }, { env })
    removeEphemeralTask(cfg, identity, item.seq)
    return null
  }
  runtime = parseSessionName(identity)!.runtime
  const peer = findPeer(readPeersIndex({ env }), personality)
  const runtimes = new Set([runtime, ...(peer?.runtimes ?? []), ...listQueuedIdentities(cfg).flatMap(id => {
    const p = parseSessionName(id); return p?.personality === personality ? [p.runtime] : []
  })])
  if ([...runtimes].some(rt => sessionAlive(buildSocketPath(rt, personality, cfg.sockDir), buildProcessAddress(rt, personality), env))) return null
  // A limit-park owns this worker's CURRENT job even after idle-reap. The next FIFO task must not
  // overtake it on the supervise tick that runs BEFORE the reset continuation pass.
  if (!item.failoverEligible && (readLimitPark(cfg, identity) || isStopped(cfg, identity))) return null
  if (item.coreNotice && findPeer(readPeersIndex({ env }), personality)?.runtime !== runtime) {
    appendLifecycleEvent(cfg.eventLogDir, { ev: 'ephemeral-core-notice-skipped', identity, seq: item.seq, reason: 'default runtime changed before drain' }, { env })
    removeEphemeralTask(cfg, identity, item.seq) // stale STATUS, never an addressed work item
    return null
  }
  const service = item.deliveryOrigin?.version === 2 ? item.deliveryOrigin : undefined
  // The disk FIFO owns an accepted work item. Once first input may have
  // started, a crash cannot make it eligible for another native submission.
  const claim = service && join(cfg.stateDir, 'notifier-first-input', service.deliveryId)
  if (claim && existsSync(claim)) {
    const proof = readAcceptance(cfg.supervisorRunDir ?? join(cfg.stateDir,'..','supervisor'), service!.deliveryId)
    if (proof?.status === 'delivered' && proof.deliveryOrigin?.correlationId === service!.correlationId) {
      removeEphemeralTask(cfg,identity,item.seq)
      rmSync(claim,{force:true})
    }
    return null
  }
  const eligible = () => !!peer && !isStopped(cfg,identity) &&
    (runtime !== 'codex' || !activeCodexAccountPark(cfg,peer.cwd,Date.now(),env))
  if (service && !eligible()) return null
  const checkpoint = claim ? () => {
    if (!eligible()) throw Error('queued route unavailable')
    mkdirSync(join(cfg.stateDir,'notifier-first-input'),{recursive:true,mode:0o700})
    writeFileSync(claim, identity, {flag:'wx',mode:0o600,flush:true})
  } : undefined
  let deliveryRuntime = runtime
  if (item.failoverEligible) {
    if (!peer) return null
    const selected = selectFailoverRuntime(cfg, peer, undefined, Date.now(), [], env)
    if (!selected.ok || !selected.value.runtime) return null
    deliveryRuntime = selected.value.runtime
    const actual = buildProcessAddress(deliveryRuntime, personality)
    if (sessionAlive(buildSocketPath(deliveryRuntime, personality, cfg.sockDir), actual, env) || readLimitPark(cfg, actual)) return null
  }
  // Durable drain trace: which item, how deep the queue.
  appendLifecycleEvent(
    cfg.eventLogDir,
    { ev: 'ephemeral-drain', identity, seq: item.seq, runtime: deliveryRuntime, fifoAtMs: item.fifoAtMs, fifoOrderNs: item.fifoOrderNs, depth: ephemeralQueueDepth(cfg, identity), ...deliveryOriginFields(item.deliveryOrigin) },
    { env },
  )
  const wake = deps.wakeFn ?? wakeOrSpawn
  const acceptedAtMs = Date.now()
  if (item.dialogClientId) {
    const runDir = cfg.supervisorRunDir
    if (!runDir || runtime !== 'codex' || deliveryRuntime !== runtime) return null
    let result: WakeResult | null = null
    const consumed = await consumeDialog({
      runDir, env, peer: personality, clientId: item.dialogClientId,
      prepare: async cwd => {
        const allowed = () => {
          const target = findPeer(readPeersIndex({ env }), personality)
          return eligible() && !isLaunchdManaged(personality, env) && !readLimitPark(cfg, identity) &&
            target?.intelligence === 'artificial' && target.cwd === cwd && target.runtimes.includes('codex') && isEphemeralPeer(cwd)
        }
        if (!allowed()) return
        const previous = latestBinding(runDir, identity)
        result = await wake({ personality, runtime: 'codex', task: '', workInput: true, suppressInitialPrompt: true, resume: false }, { cfg, env })
        if (result.status !== 'READY' || !result.woke || result.taskDelivered === false || !allowed()) return
        const b = await (deps.waitDialog ?? waitDialog)(runDir, identity)
        // A concurrent wake, /new or resume is not a clean slot for this job.
        const bindings = readIndex(runDir, identity).intervals
        if (b.generation === previous?.generation || b.startedAt < acceptedAtMs || b.to != null ||
            bindings.at(-1)?.epoch !== b.epoch ||
            bindings.some(x => x.epoch !== b.epoch && (x.generation === b.generation || x.threadId === b.threadId)) ||
            !allowed()) return
        return b
      },
      dispatch: d => (deps.dispatchDialog ?? dispatchDialog)(runDir, identity, d),
    })
    // A failed wake is retriable. Once the RPC was claimed (including
    // uncertain outcome), only the journal may reconcile, never resubmit.
    if (consumed) removeEphemeralTask(cfg, identity, item.seq)
    return result
  }
  const result = await wake({ personality, runtime: deliveryRuntime, topic: item.topic, task: item.task,
    // untilMs gates transfer INTO custody, not execution of an already accepted FIFO job.
    deliveryOrigin: service ? {...service,untilMs:undefined} : item.deliveryOrigin,
    ...(checkpoint ? {beforeFirstInput:checkpoint,beforeOpencodeInput:checkpoint,notifierGuard:eligible} : {}), ...(item.suppressInitialPrompt ? { suppressInitialPrompt: true } : {}) }, { cfg, env })
  // Remove ONLY when THIS wake actually delivered the task. On the live-session fast
  // path (READY, taskDelivered:false) a CONCURRENT wake delivered ITS OWN task — ours
  // was NOT delivered. Deleting it here would silently drop a queued task (the loss the
  // contract forbids); leaving it at the head lets the next drain (after that session
  // reaps) deliver it into a fresh session — invariant "one task = one fresh session".
  if (result.status === 'READY' && result.taskDelivered !== false) {
    // The queue bypasses routeSend's post-delivery inflight hook. Preserve the same explicit-work
    // provenance here, only AFTER this hosting actually received the queued item.
    try {
      const from = decodeEnvelope(item.task)
      const peer = findPeer(readPeersIndex({ env }), personality)
      const actual = buildProcessAddress(deliveryRuntime, personality)
      if (peer) {
        const note = { deliveryOrigin: item.deliveryOrigin, identity: actual, personality, runtime: deliveryRuntime, cwd: peer.cwd, fifoOrderNs: item.fifoOrderNs,
          nativeDeliveryId: result.deliveryId, pendingDeliveryId: result.acceptance === 'pending' ? result.deliveryId : undefined,
          sessionToken: hostSessionToken(actual, env), ts: acceptedAtMs, acceptedAtMs, sentAt: from.sentAt ?? new Date(acceptedAtMs).toISOString(),
          caller: { personality: from.fromPersonality, runtime: from.fromRuntime },
          message: item.failoverTaskId ? from.message.replace(new RegExp(`\\n\\[iapeer taskId=${item.failoverTaskId}\\]$`), '') : from.message,
          rendered: renderEnvelopeForAgent(item.task), ...(item.explicitRuntime ? { explicitRuntime: true as const } : {}),
          ...(item.failoverEligible ? { failoverEligible: true as const, failoverTaskId: item.failoverTaskId, failoverVisited: [...new Set([...(item.failoverVisited ?? []), deliveryRuntime])] } : {}) }
        noteWorkOrigin(cfg, note)
        recordFailoverTask(cfg, note)
      }
    } catch { /* a provenance write failure never invents authorization or requeues a delivered job */ }
    removeEphemeralTask(cfg, identity, item.seq)
    if (claim) rmSync(claim,{force:true})
  }
  return result
}

/**
 * Drain every identity with a non-empty queue and no live session — the daemon's
 * supervise-tick hook. ONE mechanism is the whole M3 delivery loop: the inline
 * kick after an enqueue covers the cold/empty case, and this periodic scan covers
 * (a) the next task after a reaped-ephemeral (same tick that reaped it),
 * (b) drain-on-start (the queue is durable across daemon restarts), and
 * (c) the RETRY of a failed wake (the item was left at the head). H4-guarded:
 * a launchd-managed peer is never woken by a drain (it should never have a
 * queue, but the guard is structural, not situational).
 */
export async function drainAllEphemeralQueues(cfg: LifecycleConfig, deps: DrainDeps = {}): Promise<WakeResult[]> {
  const env = deps.env ?? process.env
  const results: WakeResult[] = []
  for (const identity of listQueuedIdentities(cfg)) {
    const parsed = parseSessionName(identity)
    if (!parsed) continue
    if (isLaunchdManaged(parsed.personality, env)) continue
    try {
      const r = await drainEphemeralQueue(cfg, parsed.personality, parsed.runtime, deps)
      if (r) results.push(r)
    } catch (e) {
      results.push({ status: 'FAILED', woke: false, reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return results
}

// ─────────────────────────────────────────────────────────────────────────────
// folderLaunch / attachPeer — operator verbs (contract ЖЦ §Запуск из папки, §attach;
// Примитивы §Карта verbs). Both reuse wakeOrSpawn (one bring-up path); the difference
// is resume vs fresh and which runtime.
// ─────────────────────────────────────────────────────────────────────────────

export interface FolderLaunchOptions {
  cwd: string
  runtime?: string
  env?: NodeJS.ProcessEnv
  cfg?: LifecycleConfig
}

/**
 * `iapeer <runtime>` (launch) — bring up the peer of the CURRENT cwd, ALWAYS FRESH
 * (contract: folder-launch never resumes). personality/runtime come from the cwd's
 * profile (resolveIdentity), not an arg. The fresh session carries the initial_prompt
 * seed if the peer has one (composeFirstMessage), else a bare interactive session the
 * operator drives. Goes through wakeOrSpawn (resume:false) so H4 / the wake-lock /
 * the intelligence gate all apply — incl. H4 refusal for a launchd-managed peer (a
 * fresh folder-launch alongside its launchd session would collide on the identity).
 */
export async function folderLaunch(opts: FolderLaunchOptions): Promise<WakeResult> {
  const env = opts.env ?? process.env
  const cfg = opts.cfg ?? loadLifecycleConfig(env)
  const identity = resolveIdentity({ cwd: opts.cwd, env })
  const runtime = opts.runtime ?? identity.runtime
  const seed = composeFirstMessage(opts.cwd, '', true) // initial_prompt or '' (bare)
  return wakeOrSpawn({ personality: identity.personality, runtime, task: seed, resume: false }, { cfg, env })
}

/**
 * The runtime with the freshest transcript activity for a peer. undefined when no
 * runtime has any activity (a never-run peer). NOTE: this is NO LONGER the attach
 * default — operator runtime resolution moved to `resolvePeerRuntime` (default_runtime
 * anchored) because last-active-by-mtime is hidden state and unreliable for codex
 * (rollout flushed only on a real turn). Kept as a diagnostic / `list` helper.
 */
export function lastActiveRuntime(peer: PeerRecord, cfg: LifecycleConfig, env: NodeJS.ProcessEnv = process.env): Runtime | undefined {
  let best: Runtime | undefined
  let bestMt = -1
  for (const rt of peer.runtimes) {
    try {
      const mt = getAdapter(rt).newestActivityMtime(peer.cwd, { personality: peer.personality, env, supervisorRunDir: cfg.supervisorRunDir })
      if (mt !== null && mt > bestMt) {
        bestMt = mt
        best = rt
      }
    } catch {
      /* no adapter / no proxy for this runtime */
    }
  }
  return best
}

/** Runtimes of `peer` whose session is LIVE right now (lifecycle-local liveness,
 *  same `sessionAlive` predicate the wake/attach paths use). */
function liveRuntimesOf(peer: PeerRecord, cfg: LifecycleConfig, env: NodeJS.ProcessEnv = process.env): Runtime[] {
  return peer.runtimes.filter(rt =>
    sessionAlive(buildSocketPath(rt, peer.personality, cfg.sockDir), buildProcessAddress(rt, peer.personality), env),
  )
}

/**
 * The SINGLE runtime an operator verb (new / attach / compact) acts on when the
 * runtime arg is OMITTED, for a peer that may declare several. PREDICTABLE by
 * construction and IDENTICAL across those verbs — this is the fix for the
 * multi-runtime footgun where `new` defaulted to `default_runtime` while `attach`
 * defaulted to last-active-by-mtime, so `iapeer new <peer>` freshed one runtime
 * while `iapeer attach <peer>` resurrected the other ("new had no effect, attach
 * came up on the old session").
 *
 * Precedence (never refuses — the naive flow must self-resolve, no explicit arg):
 *   1. sole declared runtime → it.
 *   2. `default_runtime` is LIVE → `default_runtime` (the configured anchor AND the
 *      obvious running target).
 *   3. exactly ONE other runtime is live (default dead) → that live one.
 *   4. otherwise (nothing live, or 2+ live without the default) → `default_runtime`.
 *
 * The peer's runtime is governed by its CONFIGURABLE `default_runtime` (the
 * documented `iapeer default-runtime` lever), NOT by which transcript was touched
 * last — last-active-by-mtime is hidden state and unreliable for codex (its rollout
 * file is flushed only on a real model turn, so a just-spawned fresh codex session
 * reads as "older" than a stale one). To make `iapeer new/attach <peer>` (no runtime
 * arg) resolve to codex, set the peer's default to codex once; per-command runtime
 * args remain the explicit override.
 */
export function resolvePeerRuntime(peer: PeerRecord, cfg: LifecycleConfig, env: NodeJS.ProcessEnv = process.env): Runtime {
  if (peer.runtimes.length === 1) return peer.runtimes[0]
  const live = liveRuntimesOf(peer, cfg, env)
  if (live.includes(peer.runtime)) return peer.runtime
  if (live.length === 1) return live[0]
  return peer.runtime
}

export interface AttachOptions {
  personality: string
  runtime?: string
  env?: NodeJS.ProcessEnv
  cfg?: LifecycleConfig
}
export type AttachResult =
  | { ok: true; identity: string; socketPath: string; woke: boolean; runtime: Runtime }
  | { ok: false; reason: string }

/**
 * `iapeer attach <peer> [runtime]` — ensure the peer is live, then hand back the
 * socket/identity for the caller to `tmux attach`. ALWAYS RESUME (contract: attach
 * never starts fresh). Runtime: explicit arg, else `resolvePeerRuntime` (the SAME
 * resolver `new`/`compact` use — default_runtime anchored with a sole-live
 * refinement), so attach and new never disagree on which runtime "peer" means. A
 * warm-live session is attached directly; a warm-asleep one is woken with --resume
 * first (fail-loud if there is nothing to resume — a never-run peer must be folder-launched).
 */
export async function attachPeer(opts: AttachOptions): Promise<AttachResult> {
  const env = opts.env ?? process.env
  const cfg = opts.cfg ?? loadLifecycleConfig(env)
  const peer = findPeer(readPeersIndex({ env }), opts.personality)
  if (!peer) return { ok: false, reason: `peer "${opts.personality}" is not registered` }
  const runtimeResult = resolveWakeRuntime(opts.runtime, peer)
  if (opts.runtime && !runtimeResult.ok) return { ok: false, reason: runtimeResult.error.message }
  // Omitted runtime resolves IDENTICALLY to `new`/`compact` (resolvePeerRuntime):
  // default_runtime anchored, sole-live refinement, never hidden last-active — so
  // `iapeer attach <peer>` and `iapeer new <peer>` never disagree on the runtime.
  const runtime = opts.runtime ?? resolvePeerRuntime(peer, cfg)
  const identity = buildProcessAddress(runtime, opts.personality)
  const sock = buildSocketPath(runtime, opts.personality, cfg.sockDir)
  if (sessionAlive(sock, identity, env)) return { ok: true, identity, socketPath: sock, woke: false, runtime }
  const woke = await wakeOrSpawn({ personality: opts.personality, runtime, task: '', resume: true }, { cfg, env })
  if (woke.status === 'FAILED') return { ok: false, reason: woke.reason ?? 'wake failed' }
  return { ok: true, identity, socketPath: sock, woke: true, runtime }
}
