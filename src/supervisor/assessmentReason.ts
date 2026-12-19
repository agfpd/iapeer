import type { ReloadReply } from './reload.ts'

// Wire data is untrusted. Even an apparently well-formed short code could be
// a secret. Only closed-set values may cross into the lifecycle log.
const fenceCodes = [
  'fence-held', 'client-count', 'opencode-input', 'opencode-launch',
  'claude-session-read', 'claude-pid', 'claude-cwd', 'claude-id', 'claude-status', 'claude-status-stale',
  'codex-enumeration', 'codex-lsof-error', 'codex-lsof-signal', 'codex-lsof-status',
  'codex-lsof-timeout', 'codex-lsof-missing', 'codex-lsof-permission', 'codex-lsof-resource', 'codex-lsof-buffer',
  'codex-lsof-warning', 'codex-lsof-partial', 'codex-no-rollout', 'codex-multiple-rollouts',
  'codex-meta-read', 'codex-meta-type', 'codex-meta-cwd', 'codex-meta-id',
  'tail-unavailable', 'turn-missing', 'turn-not-terminal', 'terminal-before-input', 'user-before-input',
] as const
const metricCodes = [
  'usage-tail-unavailable', 'usage-malformed', 'usage-compacted', 'usage-invalidated',
  'usage-invalid', 'usage-missing',
] as const

export type FenceCode = typeof fenceCodes[number]
export type MetricCode = typeof metricCodes[number]

const legacy = new Map([
  ['input/attach is active; waiting for an unattached turn boundary', 'fence-input-or-attach'],
  ['current Codex rollout is not uniquely identifiable', 'codex-rollout-unidentified'],
  ['native Codex turn is busy or has unrecorded input', 'codex-turn-or-input'],
  ['native session identity is unknown', 'claude-session-unidentified'],
  ['native Claude session is busy or has unrecorded input', 'claude-status-or-input'],
  ['waiting for an explicit terminal Claude turn and consumed input', 'claude-turn-or-input'],
  ['native idle evidence is unavailable', 'native-idle-error'],
  ['unattributed OpenCode input', 'opencode-unattributed'],
  ['OpenCode has unaccounted input, active work or approval', 'opencode-not-idle'],
  ['OpenCode has no idle session to resume', 'opencode-no-session'],
  ['control prepareContinuity: no response within 1000ms', 'opencode-timeout'],
  ['control prepareContinuity: malformed response', 'opencode-malformed'],
  ['control prepareContinuity: connection closed without a response', 'opencode-closed'],
  ['malformed fence response', 'fence-malformed'],
  ['fence connection closed', 'fence-closed'],
  ['hosting has no input fence; waiting for its next natural restart', 'fence-timeout'],
])

export function fenceReason(r: ReloadReply) {
  if (r.diagnostic && fenceCodes.includes(r.diagnostic)) return r.diagnostic
  return legacy.get(r.error ?? '') ?? (r.pending ? 'fence-pending' : 'fence-failed')
}

export function metricReason(r: ReloadReply) {
  return r.metricDiagnostic && metricCodes.includes(r.metricDiagnostic) ? r.metricDiagnostic : 'context-missing'
}
