// codex RuntimeAdapter — the "HOW to launch / observe ONE codex session" half of
// the launch contract (src/launch/types.ts). Runtime-agnostic launch.launch
// drives it identically to claude: argv → boot dialogs → ready marker →
// activity-proxy ready-gate → permission autopilot → resume preflight. Codex is
// a tui that usesDoctrine, but the doctrine is delivered through a config field
// (`-c model_instructions_file=<f>`) rather than a dedicated flag, and resume is
// session-less (`resume --last`, codex matches the newest session for cwd
// itself). Consolidated from three frozen sources:
//
//   - Persistent-Peer/bin/codex-start.sh — argv (224: -c
//     model_instructions_file="<merged>", --dangerously-bypass-approvals-and-
//     sandbox), and the three startup-dialog auto-accepts (255-275: dir-trust
//     Enter, hooks-review Down+Enter). The update-available case is the
//     Spawned-Peer superset (codexUpdatePromptActive).
//   - Spawned-Peer/src/spawner.ts — buildCodexArgv (731-757: [resume --last]
//     --no-alt-screen -C <cwd> --dangerously-bypass-approvals-and-sandbox) and
//     hasCodexSessionForCwd (545-569: a session_meta.payload.cwd realpath-match
//     under ~/.codex/sessions/ is the resume preflight).
//   - Spawned-Peer/src/watcher.ts — codexInputReady (263-269), the boot-dialog
//     predicates (codexUpdatePromptActive/codexDirTrustActive/codexHooksReview
//     Active 253-261) + the keys the boot loop sends (382-400),
//     newestCodexSessionMtime + codexSessionCwd (200-234), and
//     answerPermissionDialog's codex branch (302-306: Down then Enter) over
//     dialogs.ts codexApprovalActive (39-45). NB the permission autopilot was
//     NOT ported (no answerPermissionDialog in this codebase): the permission
//     class is closed STRUCTURALLY instead — every peer runs
//     --dangerously-bypass-approvals-and-sandbox (buildArgs below) and init
//     bakes default_tools_approval_mode="approve", so the dialog never shows.
//
// The doctrine -c value is the bare `model_instructions_file=<f>` token: the
// TOML value-side quotes in codex-start.sh:224 exist only because that string is
// re-parsed by a shell (`printf %q`) before codex sees it; here launch.launch
// shell-quotes each argv element exactly once, so the unquoted path is correct
// and a quoted path would arrive as a literal `"..."`-wrapped (broken) TOML
// value. Order follows the FROZEN contract (types.ts:107), not the bash's
// flag order.
//
// NO currency on this path: no marketplace check, no plugin install/update — that
// is install-time (blueprint §0.6 fast-wake), not session bring-up. (codex-start
// .sh:94-122 runs the currency gate OUTSIDE the tmux launch; it is not ported.)

import { homedir } from 'os'
import { codexInputReady, codexPausedGoal, codexPromptGlyphs } from '../codexReadiness.ts'
import { join } from 'path'
import { existsSync, readdirSync, realpathSync, statSync } from 'fs'
import { preSeedCodexHooksTrust } from '../codexHooksTrust.ts'
import { codexSessionCwd, lastTimestampedEntryMs, readFirstLine } from './transcriptTail.ts'
import { boundRollout, selectedDialog } from '../../dialog/selection.ts'
import { codexParentMeta } from '../codexTurn.ts'
import { detectNumberedModal } from './modalDetect.ts'
import type { ApprovalMode, ControlCommand, ControlPlan, LaunchAdapterConfig, LaunchSpec, ObserveContext, PreparedLaunch, RuntimeAdapter } from '../types.ts'

/**
 * The `/goal` subcommands we will type into a live codex session (see executeControl → 'goal').
 *
 * DIALOG-FREE ONLY. Codex's own usage line is `/goal [<objective>|clear|edit|pause|resume]`, but:
 *   - `<objective>` on an unfinished goal opens a "Replace goal?" modal (tui/thread_goal_actions.rs
 *     `should_confirm_before_replacing_goal` → true for every status except Complete);
 *   - `edit` opens $EDITOR.
 * Both need us to blind-type past an interactive prompt, which is how a wrong option gets picked.
 * `resume` / `clear` / `pause` apply straight through. `resume` is the one that matters: it is the
 * documented user-side transition out of `blocked`, the state the model's own tools cannot leave.
 */
const GOAL_SUBCOMMANDS = new Set(['resume', 'clear', 'pause'])

// ─────────────────────────────────────────────────────────────────────────────
// Boot dialog markers (watcher.codexUpdate/DirTrust/HooksReview, 253-261)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The known codex startup dialogs and the tmux send-keys the boot loop answers
 * each with (watcher.ts:382-400, codex-start.sh:255-275). Order matters: the
 * update screen can stack in front of the trust/hooks modals, so it is matched
 * first. Each option below is verified default-highlighted, so the listed keys
 * land on the proceed path:
 *   - 'Update available!' + 'Press enter to continue' — the self-update offer;
 *     keys ['2','Enter'] decline (option 2 = "not now") so a headless peer never
 *     blocks on an update it cannot drive (watcher.ts:382-384).
 *   - 'Do you trust the contents of this directory' — first-run folder-trust;
 *     option 1 ("Yes, continue") is default-highlighted → ['Enter']
 *     (watcher.ts:386-390, codex-start.sh:261-264).
 *   - 'Hooks need review' — a new/changed plugin hooks.json; "Trust all and
 *     continue" is option 2, default selector (`›`) is on option 1 → a single
 *     '2' (select-by-number commits immediately — В41 live capture, 0.139.0).
 */
function codexUpdatePromptActive(pane: string): boolean {
  return pane.includes('Update available!') && pane.includes('Press enter to continue')
}
function codexDirTrustActive(pane: string): boolean {
  // ≤0.139 wording, and the 0.160 «Folder access / Trust this folder? › 1. Trust and continue» screen
  // (captured live 18.10.2026: a project `.codex/config.toml` appearing in an untrusted cwd raises it on
  // the next launch; unmatched, its `› 1.` row passed isInputReady and the next delivery's CR answered it).
  return pane.includes('Do you trust the contents of this directory') || (pane.includes('Trust this folder?') && pane.includes('Trust and continue'))
}
function codexHooksReviewActive(pane: string): boolean {
  return pane.includes('Hooks need review')
}
/**
 * The startup model-migration offer (tui/src/model_migration.rs, codex 0.163): «Meet <model> … › 1. Try
 * new model  2. Use existing model». Captured live 26.10.2026 on darwin: it blocked a fresh wake, the
 * delivered task never ran («model-did-not-process-task»). A peer's model is the OWNER's decision (pinned
 * via `--model` in launch.env), so the boot-driver always DECLINES: a bare '2' selects «Use existing
 * model» and commits (handle_menu_key: Char('2') → reject; codex persists [notice.model_migrations]).
 * NEVER Enter/Esc — both ACCEPT the new model (Esc is confirm, not cancel). Matched only when the opt-out
 * row is on screen: without it (can_opt_out=false) the only answer is accepting, which is not ours to give
 * — the modal stays unknown and the boot-modal fail-fast alerts the operator.
 */
function codexModelMigrationActive(pane: string): boolean {
  return pane.includes('Try new model') && pane.includes('Use existing model')
}

// codex's select-modal glyph (U+203A) — the same arrow isInputReady keys on (a numbered option row is
// `› 1. …`; the composer is `› <text>`, no leading digit-dot).
const CODEX_SELECT_GLYPH = '›'
/** Does the pane carry a KNOWN codex boot dialog (update / dir-trust / hooks-review)? unknownBlockingModal
 *  returns null for these so they stay owned by the boot-driver and are never re-routed to a human. */
function isKnownCodexBlockingSignature(pane: string): boolean {
  const goal = codexPausedGoal(pane)
  if (goal) return goal !== 'quoted'
  return codexUpdatePromptActive(pane) || codexDirTrustActive(pane) || codexHooksReviewActive(pane) || codexModelMigrationActive(pane)
}

// ─────────────────────────────────────────────────────────────────────────────
// Session activity proxy + resume preflight (watcher / spawner port)
// ─────────────────────────────────────────────────────────────────────────────

// codexSessionCwd (bounded first-line read + path-memoized) is shared from transcriptTail.ts —
// the old full-file readFileSync here read tens of MB per session file on every hot-path scan.

/** realpath a path so a symlinked cwd compares equal to the dir codex recorded;
 *  a stale/missing path falls through to the original string (the canonicalPath
 *  helper behind watcher.newestCodexSessionMtime / spawner.hasCodexSessionForCwd). */
function canonicalPath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * Newest ~/.codex/sessions/**\/*.jsonl mtimeMs whose recorded session cwd
 * realpath-matches `cwd`, or null when none (watcher.newestCodexSessionMtime,
 * 214-234). Codex files its session logs in a date-nested tree, so the scan
 * recurses. The ready-gate waits for this to strictly advance past baseline
 * (the model produced its first turn); idle accounting reads the same proxy.
 */
function codexHome(ctx?: ObserveContext): string {
  return ctx?.env?.CODEX_HOME || join(ctx?.env?.HOME || homedir(), '.codex')
}

function selected(cwd: string, ctx?: ObserveContext) {
  if (!ctx?.env || !ctx.personality) return undefined
  const b = selectedDialog(ctx.env, 'codex-' + ctx.personality, ctx.supervisorRunDir)
  if (b === undefined) return undefined // legacy embedded CLI
  return b && (boundRollout(b, codexHome(ctx), cwd) ?? null)
}

/** The newest ~/.codex/sessions/**\/*.jsonl whose recorded session cwd realpath-matches `cwd`, as
 *  {path, mt}, or null when none. Shared by newestActivityMtime (file-mtime) and lastTurnMtime (needs
 *  the PATH to read the tail). Codex nests its session logs in a date tree, so the scan recurses. */
function newestCodexSession(cwd: string, ctx?: ObserveContext): { path: string; mt: number } | null {
  const pinned = selected(cwd, ctx)
  if (pinned !== undefined) return pinned
  const root = join(codexHome(ctx), 'sessions')
  const target = canonicalPath(cwd)
  let best = { path: '', mt: 0 }
  function visit(dir: string): void {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(path)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      if (canonicalPath(codexSessionCwd(path) ?? '') !== target) continue
      try {
        const mt = statSync(path).mtimeMs
        if (mt > best.mt) best = { path, mt }
      } catch {
        /* race — entry vanished between readdir and stat */
      }
    }
  }
  visit(root)
  return best.path ? best : null
}

// ─────────────────────────────────────────────────────────────────────────────
// codexAdapter
// ─────────────────────────────────────────────────────────────────────────────

export const codexAdapter: RuntimeAdapter = {
  runtime: 'codex',
  kind: 'tui',
  usesDoctrine: true,

  /**
   * Hooks trust, re-asserted on EVERY launch (incident 18.10: oc-test-nemo/codex stopped at «PostToolUse
   * hooks — 1 hook needs review» after a rename round-trip had wiped its `[hooks.state]` — a fresh codex
   * that meets an untrusted hook waits for a human forever). The invariant «a codex peer boots to its
   * input with no human» therefore lives HERE, not only at provision time: whatever erased the trust
   * (rename, an approval-mode flip, a hand edit of config.toml), the next launch restores it. The peer's
   * `.codex/hooks.json` is operator/provider-owned configuration, trusted like its `.mcp.json`.
   * Idempotent (no write when the hashes already match); a failure is a launch WARNING, never a block —
   * the modal is still better than no session, and the warning names it.
   */
  prepareLaunch(spec, _baseEnv, cfg): PreparedLaunch {
    const env = cfg.env ?? process.env
    const hooks = join(spec.cwd, '.codex', 'hooks.json')
    const warnings: string[] = []
    if (existsSync(hooks)) {
      const t = preSeedCodexHooksTrust(hooks, env)
      if (t.state === 'failed') warnings.push(`codex hooks trust not seeded (${t.detail ?? 'unknown'}) — a review modal may block the boot`)
    }
    return { env: {}, ...(warnings.length ? { warnings } : {}) }
  },

  /**
   * Delivery markers for submitIntoTui (docs/Рантайм codex "Доставка"):
   *   - promptGlyphs ['›', '»'] — codex's input-row arrow (the same stable invariant as
   *     isInputReady's '› ' check; the exact glyph the prompt row starts with).
   *     codex-only, so a stray claude '❯' no longer false-matches.
   *   - pastePatterns '[Pasted text' / '[Image #' — kept identical to claude (the
   *     old transport union applied them to codex too, so this preserves behaviour;
   *     codex's exact paste-land glyph is a live-verify item — the envelope tail-
   *     marker remains the primary landed-signal regardless).
   */
  deliveryMarkers: {
    promptGlyphs: [...codexPromptGlyphs],
    pastePatterns: [/\[Pasted text/, /\[Image #/],
    ghostTextSgr: ['2', '38;5;246'],
  },

  // deliverHosted owns a native-receipt gate shared by cold and warm delivery. A flushed CR
  // alone does NOT prove entry into Codex's input queue (walt-trader, 28–29.10.2026).
  deliveryConfirm: 'host-receipt',

  /**
   * argv = codexBin + (resume --last when spec.resume) + the TUI args +
   * (doctrine via -c when systemPromptFile set) + bypass + extraArgs. Order is
   * the FROZEN contract (types.ts:107); the bash's flag order differs but the
   * resulting flag SET is identical.
   *
   *   - 'resume','--last'  spawner.ts:756 — ONLY when spec.resume; codex picks
   *     the newest session matching cwd itself (resolveResume merely verified one
   *     exists, so this is never a silent fresh fallback). No uuid — codex has no
   *     per-session resume ref the way claude does.
   *   - '--no-alt-screen'  spawner.ts:742 — keep codex on the main screen buffer
   *     so capture-pane sees the live TUI (the alt screen is not captured).
   *   - '-C', spec.cwd  spawner.ts:743 — codex's working-dir flag (the launch
   *     primitive also new-sessions with -c <cwd>; codex needs its own -C too).
   *   - '-c', `model_instructions_file=${spec.systemPromptFile}`  codex-start.sh
   *     :224 — ONLY when set (a tui runtime that usesDoctrine composes one).
   *     Swaps codex's compile-time BASE_INSTRUCTIONS for the merged peer
   *     doctrine; MCP/plugin/AGENTS.md layers stay intact. The path is the bare
   *     unquoted token — launch.launch shell-quotes the whole argv element once.
   *   - '--dangerously-bypass-approvals-and-sandbox'  codex-start.sh:224,
   *     spawner.ts:754 — codex YOLO; a headless peer has no owner to answer
   *     approval prompts and no reason to sandbox below its peer-cwd.
   *   - ...extraArgs  PEER_START_ARGS passthrough (LaunchSpec.extraArgs).
   * NO currency — no marketplace/install/update on this path.
   */
  buildArgv(spec: LaunchSpec, cfg: LaunchAdapterConfig): string[] {
    // Human-approval mode (docs/17). yolo (default) = the YOLO bypass flag (current fleet behavior).
    //
    // gated = codex as the EXEMPLAR (docs/17 reframe, 07.07): the peer shows its OWN NATIVE approval
    // modal in the TUI on a risky action — an attached human approves right there — while the supervisor
    // proxies that same modal to the bar (unknownBlockingModal → routeCircuitBreaker → broker card). So
    // gated launches WITHOUT the bypass and WITHOUT a broker PreToolUse hook (the hook would SILENCE the
    // native modal — that was the pre-reframe design; setApprovalMode no longer installs it on gated
    // codex). The config, session-scoped `-c` (never a host-config edit):
    //   - `approval_policy=on-request` — the model asks before a non-auto-approved action → native modal.
    //   - `sandbox_mode=workspace-write` — writes to the peer cwd (+ /tmp, $TMPDIR) are SILENT; a write
    //     OUTSIDE those is blocked → native modal. This SUPERSEDES the old `danger-full-access` (whose
    //     comment claimed ws-write would sever MCP + vault writes — DISPROVEN by the live sandbox matrix
    //     07.07): send_to_peer (MCP) goes THROUGH regardless of network_access because Seatbelt wraps the
    //     shell CHILDREN codex spawns, not the codex process itself, so the loopback MCP call is never
    //     sandboxed; and the vault is restored to writable via writable_roots just below.
    //   - `sandbox_workspace_write.writable_roots=[…]` — the extra roots (the shared memory vault, which
    //     lives OUTSIDE every peer cwd) so ROUTINE memory writes stay silent instead of popping the modal.
    //     Omitted when spec.writableRoots is empty (no memory provider). The value is a TOML inline array
    //     of strings — JSON.stringify yields exactly that (paths quoted, `"`/`\` escaped); launch shell-
    //     quotes the whole `-c` element once, so spaces/`~` in the path arrive intact. Array `-c` form
    //     verified live (codex-cli 0.142.5).
    //   - `sandbox_workspace_write.network_access=false` — pin outbound network OFF (the ws-write default,
    //     set explicitly so a codex default change can't silently open it). Real outbound stays a risk →
    //     native modal; MCP send_to_peer is unaffected (see above).
    const gated = spec.approvalMode === 'gated'
    const roots = spec.writableRoots ?? []
    return [
      cfg.codexBin,
      ...(spec.resume ? ['resume', ...(spec.exactResume && spec.resumeRef ? [spec.resumeRef] : ['--last'])] : []),
      '--no-alt-screen',
      '-C',
      spec.cwd,
      ...(spec.systemPromptFile
        ? ['-c', `model_instructions_file=${spec.systemPromptFile}`]
        : []),
      ...(gated
        ? [
            '-c',
            'approval_policy=on-request',
            '-c',
            'sandbox_mode=workspace-write',
            ...(roots.length > 0 ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`] : []),
            '-c',
            'sandbox_workspace_write.network_access=false',
          ]
        : ['--dangerously-bypass-approvals-and-sandbox']),
      ...(spec.extraArgs ?? []),
    ]
  },

  /**
   * A visible startup dialog → the keys that clear it (watcher.ts:382-400), else
   * null. Update offer is matched first (it can stack ahead of the trust/hooks
   * modals): decline with ['2','Enter']; dir-trust accepts with ['Enter']; hooks
   * -review selects "Trust all and continue" by NUMBER — a single '2'.
   *
   * В41 — hooks-review was a blind ['Down','Enter'] burst: under load a swallowed
   * Down left Enter confirming the WRONG default ("Review hooks" — the panel opens,
   * the wake stalls; the same class claude had and replaced with cursor-verified
   * stepping). CAPTURED LIVE (codex-cli 0.139.0, isolated CODEX_HOME, 03.07): the
   * modal renders numbered options with a moving `›` selector
   *     › 1. Review hooks
   *       2. Trust all and continue
   *       3. Continue without trusting (hooks won't run)
   * and a BARE DIGIT '2' selects AND commits option 2 immediately (no Enter needed;
   * trusted_hash verified written). One key — nothing can be swallowed between two.
   * The capture harness itself reproduced the burst failure live: a repeated Enter
   * on a stale dir-trust frame landed on this modal and opened the review panel.
   */
  bootDialogKeys(pane: string): string[] | null {
    // BEFORE substring matches: goal text can itself quote trust prompts.
    // Enter would activate the goal. A bare 2 commits "Leave paused".
    const goal = codexPausedGoal(pane)
    if (goal) return typeof goal === 'object' ? ['2'] : null
    // An unrecognized variant must not inherit another prompt's keys.
    if (pane.trimEnd().endsWith('enter select · esc back') && /Resume goal|Leave paused/.test(pane)) return null
    if (codexUpdatePromptActive(pane)) return ['2', 'Enter']
    if (codexDirTrustActive(pane)) return ['Enter']
    if (codexHooksReviewActive(pane)) return ['2']
    if (codexModelMigrationActive(pane)) return ['2']
    return null
  },

  /**
   * GENERIC unknown blocking-modal detector (docs/17 — yolo-robustness) — AND, since the gated reframe
   * (07.07), the catcher for codex's OWN NATIVE approval modal. codex declares no blockingConfirm: under
   * yolo the bypass flag means no modal ever shows; under gated codex shows its native `approval_policy=
   * on-request` / sandbox modal, which is a numbered `›` select — so THIS structural detector (bottom-most
   * `›` is a numbered option + ≥2 options; see modalDetect.ts) is what surfaces it to the human, exactly
   * like a truly-unforeseen modal. The daemon routes it to the human (bar card) with explicit button
   * semantics + the timing stuck-gate on top; an ATTACHED human can equally answer it in the TUI directly.
   * Known boot dialogs (owned by the boot-driver) are excluded first. NB modalDetect keys on a SELECT
   * FOOTER (isSelectFooter) — that the codex approval modal's footer matches it is a LIVE-verified
   * invariant (docs/17 §gated-codex); a codex footer that ever diverges would need its own signature here.
   */
  unknownBlockingModal(pane: string): { content: string; option1: string } | null {
    if (isKnownCodexBlockingSignature(pane)) return null
    return detectNumberedModal(pane, CODEX_SELECT_GLYPH)
  },

  /**
   * Ready for the first message iff the codex TUI composer is rendered and no
   * startup screen is still up:
   *   - pane does NOT include 'Press enter to continue' — the update screen (and
   *     other "press enter" startup prompts) is gone (belt-and-suspenders: the
   *     boot loop answers known dialogs via bootDialogKeys BEFORE asking this).
   *   - some line, trimStart, starts with '› ' or '» ' — the rendered input arrow at the
   *     start of the composer row. (Codex rotates its top-of-pane tip line, so
   *     the input arrow is the stable ready invariant — not any single tip.)
   *
   * DELIBERATELY no 'OpenAI Codex' splash check (the watcher.codexInputReady
   * heritage requirement, since removed): `resume --last` replays the prior
   * transcript ABOVE the composer, and a history taller than the pane scrolls
   * the splash box off the top of capture-pane — the predicate then stays false
   * for the entire boot deadline while the composer sits ready, failing the wake
   * `never-became-ready` and LOSING the triggering message (observed live with a
   * tall replayed history). Startup drafts also render that arrow before
   * account/read completes. The shared predicate excludes provisional startup
   * rows and a splash/placeholder without an initialized footer; pasting into
   * that draft is NOT safe (bootstrap can fail and discard it).
   */
  // mode is accepted for interface parity but ignored: codex's ready marker (the '› '
  // composer arrow) is the same whether or not it launched with the YOLO bypass flag.
  isInputReady(pane: string, _mode?: ApprovalMode): boolean {
    return codexInputReady(pane)
  },

  /**
   * Newest ~/.codex/sessions/**\/*.jsonl mtimeMs whose session_meta cwd realpath
   * -matches cwd, or null when none (watcher.newestCodexSessionMtime, 214-234).
   * The ready-gate waits for this to strictly advance past baseline; idle
   * accounting reads the same proxy.
   */
  newestActivityMtime(cwd: string, ctx?: ObserveContext): number | null {
    return newestCodexSession(cwd, ctx)?.mt ?? null
  },

  /**
   * IDLE-accounting signal: the content-timestamp of the last meaningful entry in the active codex
   * session jsonl (newest cwd-matching file), read from its tail. codex entries (event_msg /
   * response_item) carry a top-level `timestamp`, so this reflects real turn activity — immune to a
   * file re-save and to a statusline pane-log tick. null when no cwd-matching session / no timestamp.
   */
  lastTurnMtime(cwd: string, ctx?: ObserveContext): number | null {
    const s = newestCodexSession(cwd, ctx)
    return s ? lastTimestampedEntryMs(s.path) : null
  },

  /** The last TUI selection survives sleep. Never resume another rollout
   * when that exact reference fails validation. Only pre-W29 CLI hosts
   * without a binding may discover a legacy CLI candidate. */
  resolveResume(cwd: string, ctx?: ObserveContext): { ok: boolean; ref?: string; reason?: string } {
    const pinned = selected(cwd, ctx)
    if (pinned !== undefined) return pinned
      ? { ok: true, ref: pinned.meta.payload.id }
      : { ok: false, reason: 'selected Codex root unavailable; refusing another session' }
    const target = canonicalPath(cwd)
    const root = join(codexHome(ctx), 'sessions')
    let best: { ref: string; mt: number } | undefined
    function visit(dir: string): boolean {
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return false
      }
      for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          visit(path)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
        if (canonicalPath(codexSessionCwd(path) ?? '') !== target) continue
        try {
          const meta = JSON.parse(readFirstLine(path) ?? '{}')
          if (!codexParentMeta(meta) || canonicalPath(meta.payload.cwd) !== target) continue
          const ref = meta.payload?.session_id ?? meta.payload?.id
          const mt = statSync(path).mtimeMs
          if (typeof ref === 'string' && ref && (!best || mt > best.mt)) best = { ref, mt }
        } catch { /* no exact native identity: cannot authorize a resume */ }
      }
      return false
    }
    visit(root)
    return best
      ? { ok: true, ref: best.ref }
      : { ok: false, reason: 'no codex session to resume' }
  },

  /**
   * Map a control command to codex's in-session mechanism (Ф-E, docs/Control-команды).
   *   - interrupt → ['Escape']. SNAPPED LIVE (codex-cli 0.136.0): a SINGLE Escape
   *     interrupts the turn — NOT a double. (Codex's own footer says "esc to
   *     interrupt"; one Escape yields "■ Conversation interrupted". The contract's
   *     open "×1/×2?" is resolved to ×1, same as claude.) Session + context intact.
   *   - compact → type '/compact' then Enter. SNAPPED LIVE (codex-cli
   *     0.138.0): the slash EXISTS now — autocomplete documents it («summarize
   *     conversation to prevent hitting the context limit») and a live run
   *     yields «• Context compacted». The 0.136-era "codex has no /compact"
   *     finding is stale; the mapping is keyboard-identical to claude's.
   *   - goal <sub> → type '/goal <sub>' then Enter. The recovery path for a thread goal a
   *     headless peer CANNOT fix with its own tools (docs/19 §2a). Codex exposes goal control
   *     asymmetrically: the MODEL's `update_goal` may only mark complete|blocked ("pause,
   *     resume, budget-limited, and usage-limited status changes are controlled by the user or
   *     system"), and `create_goal` refuses while a goal is unfinished ("complete the existing
   *     goal first"). So once a goal is `blocked` — which a transient turn error does BY ITSELF,
   *     without the model — an agent peer has no way back and must restart its session. The
   *     capability is not missing, it is HUMAN-ONLY: the TUI's `/goal [<objective>|clear|edit|
   *     pause|resume]` calls thread/goal/set, an unconditional upsert that sets Active from any
   *     status. We are the peer's keyboard, so we press it for them.
   *
   *     Verified live 16.07.2026 on a real codex peer: a blocked goal went blocked → ACTIVE and
   *     codex resumed injecting its own continuation turns — same thread, same goal_id, no
   *     self-fresh, nothing written to codex's sqlite by us.
   *
   *     Only DIALOG-FREE subcommands are allowed (see GOAL_SUBCOMMANDS). `/goal <objective>` is
   *     deliberately NOT offered: replacing an unfinished goal opens a "Replace goal?"
   *     confirmation, and blind-typing past a modal is how you submit the wrong answer. The
   *     supported way to a NEW objective is `clear` (no goal → the peer's own `create_goal`
   *     stops being refused), which keeps the objective the AGENT's to author, not ours.
   *   - anything else → null.
   */
  executeControl(command: ControlCommand): ControlPlan | null {
    if (command.name === 'interrupt') return { sequence: [['Escape']] }
    if (command.name === 'compact') return { sequence: [['-l', '/compact'], ['Enter']], stepDelayMs: 300 }
    if (command.name === 'goal') {
      const sub = command.args?.[0]
      // Closed set — never interpolate caller text into a keystroke stream. An objective is
      // free-form and would need the modal above; a typo'd subcommand must fail here, not land
      // as literal garbage in a live composer.
      if (!sub || !GOAL_SUBCOMMANDS.has(sub)) return null
      return { sequence: [['-l', `/goal ${sub}`], ['Enter']], stepDelayMs: 300 }
    }
    if (command.name === 'voice') {
      // Native realtime voice (src/voice, docs/22). `/voice` is a TOGGLE in codex — the caller types
      // 'open' only after OBSERVING voice closed, under its per-peer lock. `/voice stop` is codex's
      // explicit, idempotent close (Inactive/Stopping → no-op). Closed set: never caller text.
      const sub = command.args?.[0]
      if (sub === 'open') return { sequence: [['-l', '/voice'], ['Enter']], stepDelayMs: 300 }
      if (sub === 'stop') return { sequence: [['-l', '/voice stop'], ['Enter']], stepDelayMs: 300 }
      return null
    }
    return null
  },
}
