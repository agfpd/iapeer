import { realpathSync } from 'node:fs'
import { isDeliveryUuid } from '../core/deliveryOrigin.ts'
import { readAcceptance, type AcceptanceRecord } from '../launch/acceptanceStore.ts'
import { codexReceiptBaseline } from '../launch/codexDelivery.ts'
import { normalizeSubmission, readCodexTurn } from '../launch/codexTurn.ts'
import { hostRunDir } from '../launch/ptyHost.ts'
import { codexCompletion } from './codexCompletion.ts'
import type { ProcessedProbe } from './index.ts'

export function hasCodexReceipt(e: Pick<ProcessedProbe, 'runtime' | 'nativeDeliveryId' | 'pendingDeliveryId' | 'codexInput'>): boolean {
  return e.runtime === 'codex' && (e.nativeDeliveryId !== undefined || e.pendingDeliveryId !== undefined || e.codexInput !== undefined)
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
    const r = readAcceptance(e.supervisorRunDir ?? hostRunDir(env), id)
    if (!r || r.status !== 'delivered' || r.resolution || !matchesCodexReceipt(e, r)) return
    const s = r.snapshot
    if (!Array.isArray(s.offsets) || !Number.isSafeInteger(s.historyOffset) ||
        (s.rollout === undefined && (s.rolloutId !== undefined || s.rolloutKey !== undefined))) return
    const selected = codexReceiptBaseline(r.home, r.cwd, r.message, s).session()
    if (!selected?.ref || (e.file !== undefined && realpathSync(e.file) !== realpathSync(selected.path))) return
    const ref = r.codexInput ?? selected.ref
    if (ref.rollout !== selected.path || ref.rolloutKey !== selected.key || ref.rolloutId !== selected.ref.rolloutId) return
    const turn = readCodexTurn(ref, selected.offset, r.message, e.afterMs)
    if (!turn) return
    const full = normalizeSubmission(r.message)
    const end = codexCompletion(turn.rows, s => normalizeSubmission(s) === full, e.afterMs, beforeMs)
    const input = { ...selected.ref, turnId: turn.turnId, inputOffset: turn.inputOffset }
    // Once a sweep observes a queued input's turn, an in-place rewrite
    // cannot silently bind that same submission to a later turn.
    const prior = e.codexInput
    if (prior && (prior.rollout !== input.rollout || prior.rolloutKey !== input.rolloutKey ||
        prior.rolloutId !== input.rolloutId || prior.turnId !== input.turnId || prior.inputOffset !== input.inputOffset)) return
    return { input, rollout: ref.rollout, rolloutId: ref.rolloutId, turnId: turn.turnId,
      message: r.message, processed: turn.processed, terminalAtMs: turn.terminalAtMs,
      terminal: end?.terminal === true, success: end?.success === true }
  } catch { return }
}
