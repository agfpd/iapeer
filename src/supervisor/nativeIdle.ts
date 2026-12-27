// A destructive-action gate, deliberately stricter than the operator-facing ActivityBoard.
// Evidence is bound to the hosted CHILD, not the newest cwd transcript (several peers may share it).
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { transcriptSlug } from '../launch/adapters/claude.ts'
import { readSessionSlices } from '../daemon/sessionfiles.ts'
import { readFirstLine } from '../launch/adapters/transcriptTail.ts'
import { bindingForChild } from '../dialog/binding.ts'
import { codexParentMeta } from '../launch/codexTurn.ts'
import type { FenceCode, MetricCode } from './assessmentReason.ts'
import type { ReloadReply } from './reload.ts'
const canonical = (p: string): string => { try { return realpathSync(p) } catch { return p } }

export function claudeNativeSession(childPid: number, cwd: string, env: NodeJS.ProcessEnv, report?: (code: FenceCode) => undefined) {
  try {
    const base = env.CLAUDE_CONFIG_DIR || join(env.HOME!, '.claude')
    const native = JSON.parse(readFileSync(join(base, 'sessions', `${childPid}.json`), 'utf8'))
    if (native.pid !== childPid) return report?.('claude-pid')
    if (typeof native.cwd !== 'string' || canonical(native.cwd) !== canonical(cwd)) return report?.('claude-cwd')
    if (typeof native.sessionId !== 'string' || !/^[a-zA-Z0-9-]+$/.test(native.sessionId)) return report?.('claude-id')
    return { native, file: join(base, 'projects', transcriptSlug(cwd), `${native.sessionId}.jsonl`) }
  } catch { return report?.('claude-session-read') }
}

export function strictClaudeIdle(text: string): { idle: boolean; at: number; userAt: number } {
  let at = 0, idle = false, userAt = 0
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line)
      if (!['assistant', 'user'].includes(r.type) || r.isSidechain || r.isMeta || r.isCompactSummary) continue
      const time = Date.parse(r.timestamp)
      if (r.type === 'user' && (typeof r.message?.content === 'string' || r.message?.content?.some?.((c: { type?: string }) => c.type === 'text'))) userAt = Math.max(userAt, Number.isFinite(time) ? time : 0)
      if (!Number.isFinite(time) || time < at) continue
      const terminal = r.type === 'assistant' && ['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(r.message?.stop_reason)
      // Equal timestamps are ambiguous without ancestry: fail closed. A later native idle status
      // alone cannot make a partial/unknown assistant record a safe terminal record.
      if (time === at) idle = idle && terminal
      else { at = time; idle = terminal }
    } catch { /* torn tail is not evidence */ }
  }
  return { idle, at, userAt }
}

export function strictCodexIdle(text: string, threadId?: string): { idle: boolean; at: number; userAt: number } {
  let at = 0, idle = false, userAt = 0
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line)
      if (threadId && r.type === 'event_msg' && r.payload?.thread_id != null && r.payload.thread_id !== threadId)
        return { idle: false, at: 0, userAt: 0 }
      const nativeUser = r.payload?.type === 'user_message' || (r.payload?.type === 'item_completed' && r.payload.item?.type === 'UserMessage')
      if (r.type === 'event_msg' && nativeUser && Number.isFinite(Date.parse(r.timestamp))) userAt = Math.max(userAt, Date.parse(r.timestamp))
      if (r.type !== 'event_msg' || !['task_started', 'task_complete', 'turn_aborted'].includes(r.payload?.type)) continue
      const time = Date.parse(r.timestamp)
      if (!Number.isFinite(time) || time < at) continue
      at = time; idle = r.payload.type !== 'task_started'
    } catch { /* no evidence */ }
  }
  return { idle, at, userAt }
}

export function nativeIdle(args: { runtime: string; childPid: number; cwd: string; env: NodeJS.ProcessEnv; lastInputAt: number }): ReloadReply {
  const { runtime, childPid, cwd, env, lastInputAt } = args
  let diagnostic: FenceCode | undefined
  const report = (code: FenceCode): undefined => { diagnostic = code }
  const pending = (error: string): ReloadReply => ({ ok: false, pending: true, error, diagnostic })
  function turnBlocked(slice: unknown, turn: ReturnType<typeof strictCodexIdle>) {
    if (!turn.idle) diagnostic = !slice ? 'tail-unavailable' : !turn.at ? 'turn-missing' : 'turn-not-terminal'
    else if (turn.at < lastInputAt) diagnostic = 'terminal-before-input'
    else if (turn.userAt < lastInputAt) diagnostic = 'user-before-input'
    else return false
    return true
  }
  try {
    if (runtime === 'claude') {
      const session = claudeNativeSession(childPid, cwd, env, report)
      if (!session) return pending('native session identity is unknown')
      const { native: s, file } = session
      if (s.status !== 'idle' || !(s.statusUpdatedAt >= lastInputAt)) {
        report(s.status !== 'idle' ? 'claude-status' : 'claude-status-stale')
        return pending('native Claude session is busy or has unrecorded input')
      }
      const slice = readSessionSlices(file, 1024 * 1024)
      const turn = strictClaudeIdle(slice?.tail ?? '')
      if (turnBlocked(slice, turn)) return pending('waiting for an explicit terminal Claude turn and consumed input')
      return { ok: true, resumeRef: s.sessionId, nativeFile: file, terminalMs: turn.at, userMs: turn.userAt, ...nativeMetrics(runtime, file) }
    }
    if (runtime === 'codex') {
      const session = codexNativeSession(childPid, cwd, env, report)
      if (!session) return pending('current Codex rollout is not uniquely identifiable')
      const { file, meta, key } = session
      const slice = readSessionSlices(file, 1024 * 1024, key)
      const turn = strictCodexIdle(slice?.tail ?? '', meta.payload.id)
      if (turnBlocked(slice, turn)) return pending('native Codex turn is busy or has unrecorded input')
      return { ok: true, resumeRef: meta.payload.id, nativeFile: file, terminalMs: turn.at, userMs: turn.userAt, ...nativeMetrics(runtime, file, key) }
    }
    return pending(`no native idle gate for ${runtime}`)
  } catch { return pending('native idle evidence is unavailable') }
}

export function codexNativeSession(childPid: number, cwd: string, env: NodeJS.ProcessEnv, report?: (code: FenceCode) => undefined) {
  try {
    const base = canonical(env.CODEX_HOME || join(env.HOME!, '.codex'))
    if (env.IAPEER_CODEX_DIALOG === '1') {
      // The remote TUI no longer owns the rollout FD. There may be other
      // loaded roots on its server, so a missing binding must not fall
      // through to lsof (or use another thread's terminal event).
      const b = bindingForChild(childPid, cwd, env)
      if (!b?.fileKey || b.tuiPid !== childPid || (env.PEER_IDENTITY && b.identity !== env.PEER_IDENTITY) ||
          (env.IAPEER_HOST_TOKEN && b.hostToken !== env.IAPEER_HOST_TOKEN) ||
          !canonical(b.path).startsWith(join(base, 'sessions') + '/')) return report?.('codex-no-rollout')
      const meta = JSON.parse(readFirstLine(b.path) ?? '{}')
      if (!codexParentMeta(meta, b.threadId)) return report?.('codex-meta-id')
      if (canonical(meta.payload.cwd) !== canonical(cwd)) return report?.('codex-meta-cwd')
      return { file: b.path, meta, key: b.fileKey }
    }
    // The runtime holds its own rollout open. Neither APFS iteration order nor mtime identifies
    // that rollout safely. No open rollout / several rollouts -> no destructive action.
    const r = spawnSync('/usr/sbin/lsof', ['-Fn', '-a', '-p', String(childPid)], { encoding: 'utf8', timeout: 1000 })
    // A failed or interrupted lsof can leave one plausible rollout in a
    // partial listing. Warnings can also indicate incomplete enumeration.
    if (r.error) {
      switch ((r.error as NodeJS.ErrnoException).code) {
        case 'ETIMEDOUT': return report?.('codex-lsof-timeout')
        case 'ENOENT': return report?.('codex-lsof-missing')
        case 'EACCES': case 'EPERM': return report?.('codex-lsof-permission')
        case 'EMFILE': case 'ENFILE': case 'EAGAIN': case 'ENOMEM': return report?.('codex-lsof-resource')
        case 'ENOBUFS': return report?.('codex-lsof-buffer')
        default: return report?.('codex-lsof-error')
      }
    }
    if (r.signal) return report?.('codex-lsof-signal')
    if (r.status !== 0) return report?.('codex-lsof-status')
    if (r.stderr?.trim()) return report?.('codex-lsof-warning')
    if (!r.stdout?.endsWith('\n')) return report?.('codex-lsof-partial')
    const files = [...new Set(r.stdout.split('\n').filter(l => l.startsWith(`n${join(base, 'sessions')}/`) && l.endsWith('.jsonl')).map(l => l.slice(1)))]
    if (files.length !== 1) return report?.(files.length ? 'codex-multiple-rollouts' : 'codex-no-rollout')
    let meta
    try { meta = JSON.parse(readFirstLine(files[0]!) ?? '{}') }
    catch { return report?.('codex-meta-read') }
    if (meta?.type !== 'session_meta') return report?.('codex-meta-type')
    if (typeof meta.payload?.cwd !== 'string' || canonical(meta.payload.cwd) !== canonical(cwd)) return report?.('codex-meta-cwd')
    if (typeof meta.payload?.id !== 'string' || !codexParentMeta(meta)) return report?.('codex-meta-id')
    return { file: files[0]!, meta, key: undefined }
  } catch { return report?.('codex-enumeration') }
}

// Per-call native footprint, never the cumulative billing counter. An unreadable
// snapshot or compaction invalidates an older sample rather than guessing.
export function contextSample(runtime: string, tail: string): number | undefined {
  const result = usage(runtime, tail)
  return typeof result === 'number' ? result : undefined
}

function usage(runtime: string, tail: string): number | MetricCode {
  for (const line of tail.split('\n').reverse()) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (runtime === 'codex') {
        if (row.type === 'compacted' || row.payload?.type === 'context_compacted') return 'usage-compacted'
        if (['user_message','task_started','turn_aborted'].includes(row.payload?.type)) return 'usage-invalidated'
        if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') continue
        const n = row.payload.info?.last_token_usage?.total_tokens
        return Number.isSafeInteger(n) && n > 0 ? n : 'usage-invalid'
      }
      if (row.isSidechain) continue
      if (row.subtype === 'compact_boundary' || row.isCompactSummary) return 'usage-compacted'
      if (row.type !== 'assistant') continue
      const u = row.message?.usage
      const parts = [u?.input_tokens, u?.cache_read_input_tokens ?? 0, u?.cache_creation_input_tokens ?? 0, u?.output_tokens]
      if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return 'usage-invalid'
      return parts.reduce((a,b) => a+b, 0) || 'usage-invalid'
    } catch { return 'usage-malformed' }
  }
  return 'usage-missing'
}

export function nativeMetrics(runtime: string, file?: string, expectedKey?: string) {
  if (!file) return {}
  try {
    const head = JSON.parse(readFirstLine(file) ?? '{}')
    const start = Date.parse(head.payload?.timestamp ?? head.timestamp)
    const slice = readSessionSlices(file, 1024 * 1024, expectedKey)
    const value = slice ? usage(runtime, slice.tail) : 'usage-tail-unavailable' as const
    return { sessionStartedMs: Number.isFinite(start) ? start : undefined,
      ...(typeof value === 'number' ? { contextTokens: value } : { metricDiagnostic: value }) }
  } catch { return {} }
}
