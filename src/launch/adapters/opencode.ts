// opencode RuntimeAdapter — the "HOW to launch / observe ONE OpenCode session" half of the
// launch contract (docs/20-opencode.md). Unlike claude/codex, NOTHING here reads the screen:
// readiness, delivery and control go through the core-owned in-process plugin
// (src/opencode/iapeer-plugin.mjs) — its runtime.ready journal line, its control socket and its
// per-message persistence ack. The native TUI is still hosted by the pty supervisor (the human
// attach surface), but the core never pastes into it.
//
// Per-launch preparation (prepareLaunch):
//   • write the plugin source into <root>/state/opencode/<p>/ (re-written every launch — the
//     installed copy is never trusted to be current);
//   • compose OPENCODE_CONFIG_CONTENT: the operator's opencode.json + inline env config, the memory
//     and capability fragments, then the core-required fields (agent.iapeer.prompt = the freshly
//     composed doctrine, the iapeer MCP, the plugin) — doctrine is re-read on EVERY process launch,
//     including resume;
//   • the plugin ABI env: IAPEER_OPENCODE_DIR / _LAUNCH_ID / _SESSION (resume only).
//
// State is personality-scoped (not cwd-scoped: two personalities may share a cwd), so the
// observation methods take the optional ObserveContext; without it they answer null/not-ok.

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { composeOpencodeConfig, hasExplicitModel, OPENCODE_AGENT, OPENCODE_PLUGIN_SOURCE, opencodePaths, writeOpencodePlugin } from '../../opencode/config.ts'
import { opencodeControl } from '../../opencode/control.ts'
import { syncOpencodePeerMcp } from '../../opencode/peerMcp.ts'
import { findPeer, readPeersIndex } from '../../registry/index.ts'
import { fileMtimeMs, readJournalFrom, readOpencodeState } from '../../opencode/journal.ts'
import { resolveDaemonMcpUrl } from '../../storage/index.ts'
import { resolveFleetBase } from '../../approval/brokerClient.ts'
import type {
  ApprovalMode,
  ControlCommand,
  ControlPlan,
  LaunchAdapterConfig,
  LaunchSpec,
  ObserveContext,
  PreparedLaunch,
  RuntimeAdapter,
} from '../types.ts'

/** Compaction is a model turn; bound it like a long turn, not like a socket round-trip. */
export const OPENCODE_COMPACT_TIMEOUT_MS = 600_000

/** Journal byte offset at prepare time, per launchID — structuralReady scans only THIS launch's lines. */
const readyOffsets = new Map<string, { offset: number; ino: number | null }>()

function newLaunchID(): string {
  return `lch_${Date.now().toString(36)}${randomBytes(6).toString('hex')}`
}

function paths(personality: string, env?: NodeJS.ProcessEnv) {
  return opencodePaths(personality, { env })
}

function controlSocket(personality: string, env?: NodeJS.ProcessEnv): string {
  return `${paths(personality, env).dir}/control.sock`
}

export const opencodeAdapter: RuntimeAdapter = {
  runtime: 'opencode',
  kind: 'tui',
  usesDoctrine: true,
  // No pty submit surface: the core never pastes into the OpenCode TUI.
  deliveryMarkers: { promptGlyphs: [] },
  deliveryConfirm: 'structural',

  buildArgv(spec: LaunchSpec, cfg: LaunchAdapterConfig): string[] {
    const argv = [cfg.opencodeBin ?? 'opencode']
    if (spec.resume && spec.resumeRef) argv.push('--session', spec.resumeRef)
    argv.push('--agent', OPENCODE_AGENT)
    // yolo (default) = the fleet's bypass posture; gated launches without it so native
    // permission requests reach the approval path (docs/17, OC10).
    if ((spec.approvalMode ?? 'yolo') === 'yolo') argv.push('--auto')
    if (spec.extraArgs?.length) argv.push(...spec.extraArgs)
    return argv
  },

  prepareLaunch(spec, baseEnv, cfg): PreparedLaunch {
    const env = cfg.env ?? process.env
    if (!spec.systemPromptFile || !existsSync(spec.systemPromptFile)) {
      throw new Error(`opencode: composed system prompt missing (${spec.systemPromptFile ?? 'none'})`)
    }
    const doctrine = readFileSync(spec.systemPromptFile, 'utf8')
    const p = paths(spec.personality, env)
    writeOpencodePlugin(spec.personality, OPENCODE_PLUGIN_SOURCE, { env })
    // Re-project the peer's claude/codex MCP servers on every launch: the projection follows its
    // sources (a server added to .mcp.json later reaches OpenCode on the next launch, no drift).
    // Best-effort — a malformed source must not block the launch (verify reports the gap).
    try {
      const rec = findPeer(readPeersIndex({ env }), spec.personality)
      syncOpencodePeerMcp(spec.personality, spec.cwd, rec?.runtimes ?? ['opencode'], { env })
    } catch {
      /* verify surfaces any resulting MCP gap */
    }
    const config = composeOpencodeConfig(
      {
        personality: spec.personality,
        doctrine,
        daemonUrl: resolveDaemonMcpUrl({ env }),
        inline: baseEnv.OPENCODE_CONFIG_CONTENT,
        approvalMode: spec.approvalMode ?? 'yolo',
      },
      { env },
    )
    const launchID = newLaunchID()
    // Offset AND inode: the plugin may rotate the journal (live → .1) on its first append, so the
    // prepare-time offset belongs to whichever generation now carries that inode.
    readyOffsets.set(launchID, existsSync(p.events) ? { offset: statSync(p.events).size, ino: statSync(p.events).ino } : { offset: 0, ino: null })
    const out: Record<string, string> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      IAPEER_OPENCODE_DIR: p.dir,
      IAPEER_OPENCODE_LAUNCH_ID: launchID,
      IAPEER_IDENTITY: spec.identity,
      // A fleet peer never self-updates (config autoupdate:false says the same; the flag also covers
      // native paths that read only the env). Updates are an operator action.
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      // docs/17: the plugin bridges native permission asks to the daemon broker only when gated.
      IAPEER_APPROVAL_MODE: spec.approvalMode ?? 'yolo',
      IAPEER_FLEET_URL: resolveFleetBase(env),
    }
    if (spec.resume && spec.resumeRef) out.IAPEER_OPENCODE_SESSION = spec.resumeRef
    const warnings = hasExplicitModel(config)
      ? []
      : [`opencode-implicit-provider: no explicit "model" in ${p.config} — OpenCode's own default provider receives the doctrine and messages`]
    // Handed to the plugin too, so they reach runtime.ready / state.json / fleet runtimes[].warnings like
    // the self-check findings (not only lifecycle.log).
    if (warnings.length) out.IAPEER_OPENCODE_WARNINGS = JSON.stringify(warnings)
    return { env: out, readyToken: launchID, warnings }
  },

  async structuralReady(spec, launchID, deadlineMs, alive, env) {
    const p = paths(spec.personality, env)
    const prepared = readyOffsets.get(launchID) ?? { offset: 0, ino: null }
    let offset = prepared.offset
    let ino = prepared.ino
    const inoOf = (path: string): number | null => { try { return statSync(path).ino } catch { return null } }
    try {
      while (Date.now() < deadlineMs) {
        let lines: ReturnType<typeof readJournalFrom>['lines'] = []
        const liveIno = inoOf(p.events)
        if (ino !== null && liveIno !== null && liveIno !== ino) {
          // Rotated since prepare: finish the old generation (now .1) from the held offset, then
          // follow the new live file from its start. Lines are filtered by launchID below.
          if (inoOf(`${p.events}.1`) === ino) lines = readJournalFrom(`${p.events}.1`, offset).lines
          offset = 0
          ino = liveIno
        } else if (ino === null) ino = liveIno
        const next = readJournalFrom(p.events, offset)
        offset = next.end
        lines = [...lines, ...next.lines]
        for (const l of lines) {
          if (l.launchID !== launchID) continue
          if (l.type === 'runtime.ready') {
            // The control socket is up before readiness is journaled; one ping proves it serves.
            const ping = await opencodeControl(controlSocket(spec.personality, env), { op: 'ping' }, 5000)
            if (!ping.ok) return { ok: false, reason: `runtime.ready seen but control ping failed: ${ping.error}` }
            if (ping.launchID !== launchID) return { ok: false, reason: `control socket answers launch ${ping.launchID}, expected ${launchID}` }
            const w = (l.properties as { warnings?: unknown } | null)?.warnings
            const warnings = Array.isArray(w) ? w.filter((x): x is string => typeof x === 'string') : []
            return warnings.length ? { ok: true, warnings } : { ok: true }
          }
          if (l.type === 'runtime.error') {
            const e = (l.properties as { error?: unknown } | null)?.error
            return { ok: false, reason: `runtime.error: ${typeof e === 'string' ? e : JSON.stringify(e)}` }
          }
        }
        if (!alive()) return { ok: false, reason: 'process exited before runtime.ready' }
        await new Promise(r => setTimeout(r, 500))
      }
      return { ok: false, reason: 'no runtime.ready before the boot deadline (plugin not loaded?)' }
    } finally {
      readyOffsets.delete(launchID)
    }
  },

  async deliver(target, text, env, input) {
    const r = await opencodeControl(controlSocket(target.personality, env), { op: 'deliver', text, input })
    if (!r.ok) return { ok: false, error: r.error ?? 'deliver failed' }
    const ref = r.launchID && r.sessionID && r.messageID
      ? { launchID: r.launchID, sessionID: r.sessionID, messageID: r.messageID } : undefined
    if (input && (!ref || input.messageID !== ref.messageID || input.sessionID !== ref.sessionID || input.launchID !== ref.launchID))
      return { ok: false, error: 'wrong OpenCode native acceptance' }
    // Old, already-hosted plugin generations can still accept ordinary IAP.
    return { ok: true, messageID: r.messageID, opencodeInput: ref }
  },

  async control(target, command, env) {
    if (command.name === 'interrupt') {
      const r = await opencodeControl(controlSocket(target.personality, env), { op: 'interrupt' })
      return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'interrupt failed' }
    }
    if (command.name === 'compact') {
      // Blocks until the native summary turn completed and session.compacted is recorded.
      const r = await opencodeControl(controlSocket(target.personality, env), { op: 'compact' }, OPENCODE_COMPACT_TIMEOUT_MS)
      return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'compact failed' }
    }
    return { ok: false, error: `opencode does not support control command "${command.name}"` }
  },

  // ── Screen predicates: deliberately inert (structural runtime). ──────────────
  bootDialogKeys(): string[] | null {
    return null
  },
  isInputReady(_pane: string, _mode?: ApprovalMode): boolean {
    return false
  },

  newestActivityMtime(_cwd: string, ctx?: ObserveContext): number | null {
    return ctx ? fileMtimeMs(paths(ctx.personality, ctx.env).events) : null
  },

  /** Busy/idle come from the plugin's state, not from a file mtime: lastActivityMs advances only on
   *  journaled native events. A busy/approval status counts as activity NOW (a long tool call). */
  lastTurnMtime(_cwd: string, ctx?: ObserveContext): number | null {
    if (!ctx) return null
    const s = readOpencodeState(paths(ctx.personality, ctx.env).state)
    if (!s) return null
    if (s.status === 'busy' || s.status === 'approval') return Date.now()
    return s.lastActivityMs
  },

  resolveResume(_cwd: string, ctx?: ObserveContext): { ok: boolean; ref?: string; reason?: string } {
    if (!ctx) return { ok: false, reason: 'opencode resume needs the personality (no observation context)' }
    const s = readOpencodeState(paths(ctx.personality, ctx.env).state)
    if (!s?.sessionID) return { ok: false, reason: `no recorded OpenCode session for "${ctx.personality}"` }
    return { ok: true, ref: s.sessionID }
  },

  // Control goes through `control` above; there is no pty key plan.
  executeControl(_command: ControlCommand): ControlPlan | null {
    return null
  },
}
