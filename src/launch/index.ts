// Launch — the single runtime-AGNOSTIC session bring-up primitive + adapter
// dispatch. `launch` is the generalized form of the Ф2 wakeOrSpawn inline boot
// loop + ready-gate (lifecycle/index.ts): pre-clean stale tmux server →
// new-session -d with adapter.buildArgv → pipe-pane → session self-TTL → (tui)
// boot dialogs + first-message delivery → ready-gate on adapter.newestActivity
// Mtime. Every runtime specific (argv flags, boot dialogs, ready marker, activity
// proxy) comes through the RuntimeAdapter; this file holds NO runtime strings.
//
// Ownership split (blueprint §1, §7): launch = HOW to bring up ONE session
// (runtime-agnostic). It carries NO lifecycle concerns (no wake-lock, no
// registry/findPeer, no launchd guard, no session-state, no supervise/reap —
// those stay in lifecycle/index.ts, which calls launch) and NO currency (no
// marketplace / plugin install / update — that is install-time). lifecycle
// decides WHEN/HOW-MANY and hands launch a fully-resolved LaunchSpec + adapter.

import { existsSync, mkdirSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { type Runtime } from '../core/constants.ts'
import { buildLaunchInvocation } from './invocation.ts'
import { deliverHosted, hostSessionAlive, hostSessionToken, killPtyHost, markHostReady, startPtyHost, waitHostReady } from './ptyHost.ts'
import { appendLifecycleEvent } from '../lifecycle/eventlog.ts'
import { claudeAdapter } from './adapters/claude.ts'
import { codexAdapter } from './adapters/codex.ts'
import { telegramAdapter } from './adapters/telegram.ts'
import { notifierAdapter } from './adapters/notifier.ts'
import { voicetalkAdapter } from './adapters/voicetalk.ts'
import { webAdapter } from './adapters/web.ts'
import { opencodeAdapter } from './adapters/opencode.ts'
import type {
  LaunchConfig,
  LaunchFn,
  LaunchResult,
  LaunchSpec,
  RuntimeAdapter,
} from './types.ts'

// Re-export the launch contract so consumers (lifecycle, cli) import from the
// module index, not the frozen types file directly.
export type {
  ComposePromptInput,
  ComposeSystemPrompt,
  PromptDomainBlock,
  PublicPeerSummary,
  LaunchAdapterConfig,
  LaunchConfig,
  LaunchFn,
  LaunchResult,
  LaunchSpec,
  RuntimeAdapter,
} from './types.ts'

// Always-on launchd plist generation (infra runtimes). launchdRun.ts is a CLI
// entrypoint (referenced by the generated plist via its file path) — deliberately
// NOT re-exported here, to avoid an index ↔ launchdRun import cycle.
export {
  launchdLabel,
  launchAgentsDir,
  launchdPlistPath,
  resolveAlwaysOnTarget,
  existingAlwaysOnPlists,
  renderLaunchdPlist,
  installAlwaysOnPlist,
  installedPlistRuntime,
  isFoundationOwnedPlist,
  launchctlBootstrap,
  setLaunchdEnabled,
  isLaunchdDisabled,
  parseLaunchdDisabled,
  bootstrapJobCore,
  cycleLaunchdJob,
  cycleLaunchdJobCore,
  cycleDaemon,
  cycleDaemonCore,
  resolveExecutable,
  IAPEER_PLIST_OWNER_KEY,
} from './launchd.ts'
export type {
  AlwaysOnTarget,
  PeerPlistEntry,
  LaunchdPlistSpec,
  InstallAlwaysOnPlistOptions,
  BootstrapResult,
  BootstrapState,
  BootstrapCoreDeps,
  BootstrapCoreResult,
  DaemonRestartResult,
  DaemonRestartState,
  LaunchdJobCycleResult,
  LaunchdJobCycleState,
  LaunchctlRunner,
} from './launchd.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Adapter dispatch — claude/codex (tui) + telegram/notifier (router, infra).
// ─────────────────────────────────────────────────────────────────────────────

export function getAdapter(runtime: Runtime): RuntimeAdapter {
  if (runtime === 'claude') return claudeAdapter
  if (runtime === 'codex') return codexAdapter
  if (runtime === 'telegram') return telegramAdapter
  if (runtime === 'notifier') return notifierAdapter
  if (runtime === 'voicetalk') return voicetalkAdapter
  if (runtime === 'web') return webAdapter
  if (runtime === 'opencode') return opencodeAdapter
  throw new Error(`no launch adapter for runtime "${runtime}"`)
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

function fail(identity: string, reason: string): LaunchResult {
  return { status: 'FAILED', identity, process_address: identity, reason }
}

function ready(identity: string): LaunchResult {
  return { status: 'READY', identity, process_address: identity }
}

// ─────────────────────────────────────────────────────────────────────────────
// Exit-cause observability — the supervisor records WHY a hosted session's child
// died (dead_status/dead_signal) into <exitLogDir>/exits.log at the moment of death
// (a death-EVENT, host=supervisor), passed in via startPtyHost's exitLogPath. The
// daemon's supervise tick learns of the death post-factum (reaped-gone) and reads
// the cause from that log.
// ─────────────────────────────────────────────────────────────────────────────

/** The exit-cause log file (sibling to lifecycle.log) the supervisor appends death-EVENTs to. */
export function exitLogPath(exitLogDir: string): string {
  return `${exitLogDir}/exits.log`
}

// ─────────────────────────────────────────────────────────────────────────────
// launch — bring up ONE session (runtime-agnostic via the adapter)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The intelligence gate — launch step (0), extracted as a PURE predicate so it is
 * unit-testable in isolation (no bring-up, never touches the pty host). A channel
 * adapter that declares `allowedIntelligences` (telegram/voicetalk → ['natural',
 * 'absent']) refuses a peer whose nature is NOT in the set — and refuses too when
 * the nature is unknown (cannot confirm). Returns the fail-loud reason string, or
 * `null` when the gate PASSES (the peer may proceed to bring-up).
 */
export function intelligenceGateReason(adapter: RuntimeAdapter, spec: LaunchSpec): string | null {
  if (adapter.allowedIntelligences && (spec.intelligence == null || !adapter.allowedIntelligences.includes(spec.intelligence))) {
    return (
      `runtime "${spec.runtime}" requires intelligence ∈ {${adapter.allowedIntelligences.join(', ')}}, ` +
      `peer "${spec.personality}" is ${spec.intelligence ?? 'unknown'} — refusing to launch`
    )
  }
  return null
}

export const launch: LaunchFn = async (
  spec: LaunchSpec,
  adapter: RuntimeAdapter,
  firstMessage: string,
  cfg: LaunchConfig,
): Promise<LaunchResult> => {
  const { identity, socketPath: sock, cwd } = spec
  const env = cfg.env ?? process.env

  // (0) Intelligence gate (fail-loud BEFORE any bring-up work): an adapter that declares
  //     allowedIntelligences (telegram/voicetalk → ['natural','absent']) refuses a peer whose
  //     nature is not IN the set — and refuses too when the nature is unknown (cannot confirm).
  //     A channel runtime carries a human (natural) OR a faceless service bot (absent), never an
  //     LLM agent (artificial). Ports the persistent-peer FATAL human-channel guard, relaxed to
  //     first-class faceless service bots (docs/Рантайм-адаптеры).
  const gateReason = intelligenceGateReason(adapter, spec)
  if (gateReason) return fail(identity, gateReason)

  // (0.5) Ensure the socket's PARENT dir exists before `tmux new-session -S <sock>` —
  //       tmux does NOT create it and fails SILENTLY (the session "dies immediately")
  //       when the dir is absent. In prod the sock dir is /tmp (always there) so this
  //       never bites; it bites a sandbox/test with an IAPEER_SOCK_DIR override pointing
  //       at a not-yet-created dir. Symmetric to the cfg.logDir mkdir before pipe-pane.
  mkdirSync(dirname(sock), { recursive: true })

  // ── PTY-SUPERVISOR HOSTING — the DEFAULT (opt-out per-peer via `.no-pty-host`) ─────────────────────
  // By default a tui peer is HOSTED by the supervisor (it owns the pty + boot-driver + pane-log) instead
  // of `tmux new-session`. The supervisor serves the SAME launch-composed argv+env (buildLaunchInvocation,
  // the single source the tmux path also uses), so the hosted session is parity-identical. Readiness is
  // read off the pane-log model (the supervisor's boot-driver answers startup dialogs internally);
  // delivery goes over the supervisor socket. UNCONDITIONAL SPAWN-FALLBACK: any host-bringup failure
  // falls through to the tmux path below — a hosted peer is NEVER worse than tmux ON SPAWN. Opt-OUT
  // (`.no-pty-host` marker) → this whole block is skipped and the tmux path is byte-identical (golden);
  // it is the dev/debug escape valid only while tmux still exists. Routers (telegram/notifier) are ALSO
  // hosted by default (cutover infra-track): launchd STILL owns their lifecycle via run-infra (H4) — the
  // supervisor only provides the pty + delivery socket + pane-log; the router branch below skips every
  // TUI phase (no boot dialogs — BOOT_ADAPTERS has no router entry so the supervisor's boot-driver is
  // skipped; no transcript ready-gate — newestActivityMtime=null). @xterm stays out of THIS process
  // (ptyHost: @xterm-free start + deliver + sessionAlive; readiness's @xterm import is dynamic and only
  // loads here, default-on — and the router branch never reaches it).
  if (adapter.kind === 'tui' || adapter.kind === 'router') {
    const invocation = buildLaunchInvocation(spec, adapter, cfg)
    // Supervisor capability, not an adapter or peer-controlled launch flag.
    // Never adopt an existing embedded PTY in place. Fake runtimes in tests
    // only opt in explicitly, even if cfg.env is sparse.
    const sandbox = env.IAPEER_TEST_SANDBOX === '1' || process.env.IAPEER_TEST_SANDBOX === '1'
    if (spec.runtime === 'codex' && (env.IAPEER_CODEX_DIALOG === '1' ||
        (process.platform === 'darwin' && !sandbox && env.IAPEER_CODEX_DIALOG !== '0')))
      invocation.env.IAPEER_CODEX_DIALOG = '1'
    else delete invocation.env.IAPEER_CODEX_DIALOG
    // Structural runtimes (opencode) prepare launch artifacts + extra env BEFORE spawn. The identity
    // ABI stays authoritative: prepared env never overrides PEER_PERSONALITY/RUNTIME/IDENTITY.
    let readyToken: string | undefined
    const loggedWarnings = new Set<string>()
    if (spec.runtime === 'codex' && cfg.pluginTrustConfigPath) {
      try {
        const { reconcilePluginTrust } = await import('./codexPluginTrust.ts')
        await reconcilePluginTrust({ configPath: cfg.pluginTrustConfigPath, eventLogDir: cfg.exitLogDir, codexBin: cfg.codexBin, cwd, env: invocation.env })
      } catch (e) {
        appendLifecycleEvent(cfg.exitLogDir, { ev: 'launch-warning', identity, warning: `plugin hook trust: ${e instanceof Error ? e.message : String(e)}` }, { env })
      }
    }
    if (adapter.prepareLaunch) {
      try {
        const prepared = adapter.prepareLaunch(spec, invocation.env, cfg)
        const { PEER_PERSONALITY, PEER_RUNTIME, PEER_IDENTITY } = invocation.env
        invocation.env = { ...invocation.env, ...prepared.env, PEER_PERSONALITY, PEER_RUNTIME, PEER_IDENTITY }
        readyToken = prepared.readyToken
        for (const w of prepared.warnings ?? []) {
          loggedWarnings.add(w)
          appendLifecycleEvent(cfg.exitLogDir, { ev: 'launch-warning', identity, warning: w }, { env })
        }
      } catch (e) {
        return fail(identity, `launch preparation failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    mkdirSync(cfg.logDir, { recursive: true, mode: 0o700 }) // the supervisor writes the pane-log here
    const paneLogPath = `${cfg.logDir}/${identity}.log`
    // SESSION-START BOUNDARY (premature-ready fix): the pane-log is a SHARED append-only file across a
    // peer's session lineage. Capture its size BEFORE the supervisor opens+writes it, so the hosted
    // ready-gate (waitHostReady → paneLogViewport) renders ONLY this session's bytes — never a PRIOR
    // session's last frame, which (a `❯ ready` row) would satisfy isInputReady before the fresh runtime
    // has painted → a premature deliver into a still-booting session → the first message is LOST and the
    // model never produces a turn. Captured here, before startPtyHost spawns the writer (single writer).
    const paneLogStartByte = existsSync(paneLogPath) ? statSync(paneLogPath).size : 0
    const host = await startPtyHost({
      identity,
      runtime: spec.runtime,
      cwd,
      paneLogPath,
      exitLogPath: cfg.exitLogDir ? exitLogPath(cfg.exitLogDir) : undefined,
      invocation,
      ...(cfg.alwaysOn && spec.runtime === 'notifier' ? { notifierOriginHost: true as const } : {}),
      env, // sandbox the supervisor run-dir (serve-spec + detached spawn) via the injected env
    })
    if (host.ok) {
      // ROUTER (telegram/notifier): no startup dialogs and no transcript. The session is "up" the
      // instant the supervisor child is serving — symmetric to the tmux router path, where launch
      // returns READY the moment `tmux new-session` succeeds and the always-on caller (runAlwaysOn)
      // does its own BOOT_RECHECK to catch an immediate child-death. Always-on routers launch with an
      // EMPTY firstMessage; deliveries arrive LATER over the socket (deliverHosted → child stdin → the
      // router's <iap>-marker stdin reader). So confirm the hosted session is live and return ready —
      // no waitHostReady (would load @xterm for nothing), no first-message deliver, no ready-gate.
      if (adapter.kind === 'router') {
        if (hostSessionAlive(identity, env)) {
          markHostReady(identity, env) // a router is up the instant its child serves
          return ready(identity)
        }
        return fail(identity, 'hosted router session not alive immediately after bringup')
      }
      const hostingToken = hostSessionToken(identity, env)
      // STRUCTURAL runtime (opencode): readiness = the runtime's own ready record for THIS launch, and
      // the first message goes through the adapter's deliver, whose ack means THIS message is persisted
      // natively (a durable native queue) — so there is no pane gate and no activity ready-gate.
      if (adapter.structuralReady && readyToken) {
        const r = await adapter.structuralReady(spec, readyToken, Date.now() + cfg.bootDeadlineSecs * 1000, () => hostSessionAlive(identity, env), env)
        if (!r.ok) {
          // A bring-up that never reached ready must not linger as a live-looking host (incident 18.10).
          killPtyHost(identity, env, { reason: 'launch-structural-never-ready' })
          return fail(identity, `never-became-ready (structural: ${r.reason ?? 'unknown'})`)
        }
        if (!cfg.beforeOpencodeInput || !firstMessage.trim()) markHostReady(identity, env, hostingToken)
        for (const w of r.warnings ?? []) {
          if (!loggedWarnings.has(w)) appendLifecycleEvent(cfg.exitLogDir, { ev: 'launch-warning', identity, warning: w }, { env })
        }
        if (firstMessage.trim().length === 0) return ready(identity)
        if (!adapter.deliver) return fail(identity, 'structural runtime has no deliver hook')
        let allocated
        if (cfg.beforeOpencodeInput) {
          const { opencodeControl } = await import('../opencode/control.ts')
          const { opencodePaths } = await import('../opencode/config.ts')
          const response = await opencodeControl(join(opencodePaths(spec.personality, { env }).dir, 'control.sock'),
            { op: 'allocateInput', launchID: readyToken })
          if (!response.ok || response.launchID !== readyToken || !response.sessionID || !response.messageID) {
            if (hostingToken === hostSessionToken(identity, env)) killPtyHost(identity, env, { reason: 'first-input-allocation-failed' })
            return fail(identity, 'cannot allocate exact OpenCode input; nothing submitted')
          }
          allocated = { launchID: readyToken, sessionID: response.sessionID, messageID: response.messageID }
          try { cfg.beforeOpencodeInput(allocated) }
          catch {
            if (hostingToken === hostSessionToken(identity, env)) killPtyHost(identity, env, { reason: 'first-input-checkpoint-failed' })
            return fail(identity, 'cannot save OpenCode first-input checkpoint; nothing submitted')
          }
        }
        // A cold launch can outlive the selected Web route. The structural
        // adapter does not pass through the PTY's connected-socket guard.
        if (!allocated && cfg.notifierGuard && !cfg.notifierGuard())
          return {...fail(identity, 'route changed before structural delivery'), inputStarted:false}
        const d = await adapter.deliver({ personality: spec.personality, identity }, firstMessage, env, allocated)
        if (allocated) {
          let published = false
          try { markHostReady(identity, env, hostingToken); published = true }
          catch { /* The durable checkpoint still owns the submit across replacement. */ }
          if (!d.ok || !published || !hostSessionAlive(identity, env)) {
            return { ...ready(identity), opencodeInput: allocated, inputUncertain: true }
          }
        }
        if (!d.ok) return fail(identity, `structural deliver failed: ${d.error}`)
        return { ...ready(identity), opencodeInput: d.opencodeInput }
      }
      // BOOT: the supervisor's boot-driver dismisses startup dialogs internally; wait for the input
      // surface via the pane-log model, then deliver over the socket + ready-gate on a model turn —
      // the SAME shape as the tmux boot/deliver/ready-gate below, with host equivalents.
      const hostReady = await waitHostReady(
        { identity, logDir: cfg.logDir, adapter, bootDeadlineSecs: cfg.bootDeadlineSecs, modalStableSecs: cfg.bootModalSecs, paneLogStartByte, approvalMode: spec.approvalMode, env,
          dialog: spec.runtime === 'codex' && invocation.env.IAPEER_CODEX_DIALOG === '1' },
        sleep,
      )
      if (!hostReady.ready && hostReady.bootModal) {
        // An unrecognized modal nothing will answer: fail NOW (not at bootDeadline) so the wake lock is
        // released and the caller hears an explicit reason. Same teardown as never-ready below.
        killPtyHost(identity, env, { reason: 'launch-unknown-boot-modal' })
        const first = hostReady.bootModal.content.split('\n').map(l => l.replace(/[\u2500-\u257f]/g, ' ').trim()).find(Boolean) ?? ''
        return { ...fail(identity, `unknown-boot-modal (hosted: an unrecognized dialog blocks the boot — "${first.slice(0, 120)}"; option 1: "${hostReady.bootModal.option1.slice(0, 80)}")`), bootModal: hostReady.bootModal }
      }
      if (!hostReady.ready) {
        // Tear the host down: a process that never painted its input surface (hung before main —
        // codex in dyld, 18.10) otherwise lived on under a healthy supervisor, read as ● by list and
        // «live» by delivery, and swallowed a message with a false ok. Gone, the ledger redelivers its
        // entries to the next session.
        killPtyHost(identity, env, { reason: 'launch-never-ready' })
        return { ...fail(identity, 'never-became-ready (hosted: supervisor input surface not ready)'), inputStarted: false }
      }
      if (firstMessage.trim() && cfg.beforeFirstInput) {
        try { cfg.beforeFirstInput() }
        catch {
          if (hostingToken === hostSessionToken(identity, env)) killPtyHost(identity, env, { reason: 'first-input-checkpoint-failed' })
          return fail(identity, 'cannot save first-input checkpoint; nothing submitted')
        }
      }
      markHostReady(identity, env, hostingToken)
      if (firstMessage.trim().length === 0) return ready(identity) // bare bring-up — no message to deliver
      // В18 — snap the ready-gate baseline AFTER boot, not before. newestActivityMtime is a raw
      // transcript-file mtime that BOOT ITSELF advances: codex writes its rollout-jsonl on start,
      // a claude-resume re-saves the transcript. Captured before waitHostReady, those boot writes
      // alone push mtime past the baseline, so the gate below fires on the boot write — NOT on the
      // model PROCESSING firstMessage — returning ready/taskDelivered while the message is unseen
      // (silent loss). Snapped here — post-boot, pre-deliver — only the model's own turn advances it.
      const baselineMtime = adapter.newestActivityMtime(cwd, { personality: spec.personality, env }) ?? 0
      // INSTRUMENTATION (premature-ready diagnosis): record the session-start boundary and how much THIS
      // session had written into the shared pane-log by the time the ready-gate fired. On a recurrence,
      // paneLogBytes ≈ paneLogStartByte (ready seen though the new session wrote ~nothing) localizes a
      // residual stale-frame read; a healthy fresh boot writes well beyond startByte before readiness.
      appendLifecycleEvent(
        cfg.exitLogDir,
        {
          ev: 'hosted-deliver',
          identity,
          paneLogStartByte,
          paneLogBytes: existsSync(paneLogPath) ? statSync(paneLogPath).size : 0,
        },
        { env },
      )
      const d = await deliverHosted(identity, firstMessage, env, cfg.deliveryOrigin, cfg.notifierGuard)
      if (!d.ok) return { ...fail(identity, `hosted deliver failed: ${d.error}`), inputStarted: d.inputStarted }
      if (d.acceptance === 'pending') return { ...ready(identity), acceptance: 'pending', deliveryId: d.deliveryId }
      // Native acceptance already proves this input. A second mtime gate can only turn an
      // accepted task into a false refusal (short turn/re-save race), causing a duplicate.
      if (adapter.deliveryConfirm === 'host-receipt') return { ...ready(identity), deliveryId: d.deliveryId }
      const readyDeadline = Date.now() + cfg.readyGateSecs * 1000
      while (Date.now() < readyDeadline) {
        await sleep(2000)
        if (!hostSessionAlive(identity, env)) return fail(identity, 'hosted session vanished during ready-gate')
        if (cfg.confirmFirstInput ? cfg.confirmFirstInput() :
          (adapter.newestActivityMtime(cwd, { personality: spec.personality, env }) ?? 0) > baselineMtime) return ready(identity)
      }
      return fail(identity, 'model-did-not-process-task (hosted: no activity advance after delivery)')
    }
    // pty-only: no tmux fallback — a failed host bringup fails the launch (loud, not silent).
    appendLifecycleEvent(cfg.exitLogDir, { ev: 'pty-host-failed', identity, reason: host.error }, { env })
    return { ...fail(identity, `pty host bringup failed: ${host.error ?? 'unknown error'}`), inputStarted: false }
  }
  return fail(identity, `unsupported adapter kind "${adapter.kind}"`)
}
