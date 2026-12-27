import { realpathSync } from 'node:fs'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { readAcceptance, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'
import { normalizeSubmission, readCodexTurn } from '../launch/codexTurn.ts'
import { hostRunDir } from '../launch/ptyHost.ts'
import { codexCompletion } from './codexCompletion.ts'
import { selectedDialog } from '../dialog/selection.ts'
import type { ProcessedProbe } from './index.ts'

export function hasCodexReceipt(e: Pick<ProcessedProbe, 'runtime' | 'nativeDeliveryId' | 'pendingDeliveryId' | 'codexInput'>): boolean {
  return e.runtime === 'codex' && (e.nativeDeliveryId !== undefined || e.pendingDeliveryId !== undefined || e.codexInput !== undefined)
}

/** Assessments are submitted while holding the supervisor fence, not
 * through IAP. On a managed root they still need a pre-submit epoch,
 * exact post-baseline user + native TUI item. Raw Web text cannot serve. */
export function codexAssessmentProof(e: ProcessedProbe, env: NodeJS.ProcessEnv, beforeMs?: number) {
  const a = e.codexAssessment
  if (!a || !/^\[iapeer assessment v1 id=[0-9a-f-]{36}\]\n/.test(e.rendered)) return
  const b = selectedDialog(env, 'codex-' + e.personality, e.supervisorRunDir)
  if (!b?.fileKey || b.identity !== e.identity || b.generation !== a.generation || b.epoch !== a.epoch ||
      b.path !== e.file || a.offset < b.from) return
  const ref = { rollout: b.path, rolloutId: b.threadId, rolloutKey: b.fileKey }
  const turn = readCodexTurn(ref, a.offset, e.rendered, e.ts, undefined, b)
  if (!turn) return
  const full = normalizeSubmission(e.rendered)
  const end = codexCompletion(turn.rows, s => normalizeSubmission(s) === full, e.ts, beforeMs)
  return { processed: turn.processed, terminal: end?.terminal === true, success: end?.success === true }
}

export function codexReceiptHosting(identity: string, id: string, env: NodeJS.ProcessEnv): string | undefined {
  const r = readAcceptance(hostRunDir(env), id)
  if (r?.id === id && r.identity === identity && typeof r.token === 'string' && r.token.trim()) return 'host:' + r.token.trim()
}

export function matchesCodexReceipt(e: ProcessedProbe, r: AcceptanceRecord): boolean {
  try {
    const id = e.nativeDeliveryId ?? e.pendingDeliveryId
    if (!isDeliveryUuid(id) || r.id !== id || (e.pendingDeliveryId !== undefined && e.pendingDeliveryId !== id) ||
        e.runtime !== 'codex' || r.identity !== 'codex-' + e.personality || (e.identity !== undefined && e.identity !== r.identity) ||
        !r.token.trim() || e.sessionToken !== 'host:' + r.token.trim() || realpathSync(r.cwd) !== realpathSync(e.cwd) ||
        !e.rendered.trim()) return false
    // Fresh wake may prepend initial_prompt. Only the full receipt (including
    // that seed) may match the native user, never a substring or quoted ID.
    const submitted = e.rendered + '\n[iapeer deliveryId=' + id + ']'
    return r.message === submitted || r.message.endsWith('\n\n' + submitted)
  } catch { return false }
}

/** The ID is a lookup key, not proof. No CWD scan or text fallback after a
 * miss. Works on old unbound receipts using the same history gate as launch. */
export function nativeCodexProof(e: ProcessedProbe, env: NodeJS.ProcessEnv, beforeMs?: number) {
  try {
    const id = e.nativeDeliveryId ?? e.pendingDeliveryId
    if (!isDeliveryUuid(id)) return
    const runDir = e.supervisorRunDir ?? hostRunDir(env)
    const r = readAcceptance(runDir, id)
    if (!r || r.status !== 'delivered' || r.resolution || !matchesCodexReceipt(e, r)) return
    const s = r.snapshot
    if (!Array.isArray(s.offsets) || !Number.isSafeInteger(s.historyOffset) ||
        (s.rollout === undefined && (!s.dialog && s.rolloutId !== undefined || s.rolloutKey !== undefined)) ||
        (s.dialog && (s.dialog.identity !== r.identity || s.dialog.hostToken !== e.sessionToken))) return
    const selected = codexReceiptBaseline(r.home, r.cwd, r.message, s, undefined, runDir).session()
    if (!selected?.ref || (e.file !== undefined && realpathSync(e.file) !== realpathSync(selected.path))) return
    const ref = r.codexInput ?? selected.ref
    if (ref.rollout !== selected.path || ref.rolloutKey !== selected.key || ref.rolloutId !== selected.ref.rolloutId) return
    const turn = readCodexTurn(ref, selected.offset, r.message, e.afterMs, undefined, selected.dialog)
    if (!turn) return
    if (selected.dialog?.to != null && turn.inputOffset >= selected.dialog.to) return
    const full = normalizeSubmission(r.message)
    const end = codexCompletion(turn.rows, s => normalizeSubmission(s) === full, e.afterMs, beforeMs)
    const input = { ...selected.ref, turnId: turn.turnId, inputOffset: turn.inputOffset }
    // Once a sweep observes a queued input's turn, an in-place rewrite
    // cannot silently bind that same submission to a later turn.
    const prior = e.codexInput
    if (prior && (prior.rollout !== input.rollout || prior.rolloutKey !== input.rolloutKey ||
        prior.rolloutId !== input.rolloutId || prior.turnId !== input.turnId || prior.inputOffset !== input.inputOffset)) return
    return { input, rollout: ref.rollout, rolloutId: ref.rolloutId, turnId: turn.turnId,
      ...(selected.dialog ? { dialogEpoch: selected.dialog.epoch } : {}),
      message: r.message, processed: turn.processed, terminalAtMs: turn.terminalAtMs,
      terminal: end?.terminal === true, success: end?.success === true }
  } catch { return }
}
