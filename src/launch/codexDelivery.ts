// Codex's pty ACK proves bytes, not submission. Keep this gate below launch AND warm transport.
// Native evidence: rust-v0.164.0 chatwidget/input_submission.rs (history), input_queue.rs (preview),
// and external_writer_view_shows_notice_instead_of_composer.snap (read-only ownership conflict).
import { isDeliveryUuid, type DeliveryOrigin } from '../core/deliveryOrigin.ts'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { codexSessionCwd, readFirstLine } from './adapters/transcriptTail.ts'
import { deliverToHost, sendControlToHost, type DeliverResult } from '../supervisor/deliver.ts'
import { pidPath, servePath } from '../supervisor/paths.ts'
import { captureHostState } from '../supervisor/capture.ts'
import { randomUUID } from 'node:crypto'
import { pidStartToken } from '../supervisor/paths.ts'
import { acceptancePath, writeAcceptance, type AcceptanceRecord, type ReceiptSnapshot } from './acceptanceStore.ts'
import { execFile, spawnSync } from 'node:child_process'
import { codexInputObstacle } from './codexReadiness.ts'

export interface CodexInputState { text: string; composerOccupied: boolean }
const normalize = (s: string) => s.replace(/\r/g, '').trim()
const flat = (s: string) => s.replace(/\s+/g, ' ').trim()
const canonical = (p: string) => { try { return realpathSync(p) } catch { return p } }
const size = (p: string) => { try { return statSync(p).size } catch { return 0 } }
function fileKey(s: { dev: number; ino: number }) { return `${s.dev}:${s.ino}` }
function tail(p: string, offset: number, key?: string): string {
  let fd: number | undefined
  try {
    const n = size(p) - offset
    // No unbounded reads on the router event loop; missing/rotated/over-budget evidence fails closed.
    if (n <= 0 || n > 2 * 1024 * 1024) return ''
    fd = openSync(p, 'r')
    if (key && fileKey(fstatSync(fd)) !== key) return ''
    const b = Buffer.alloc(n)
    const got = readSync(fd, b, 0, n, offset)
    return b.subarray(0, got).toString('utf8')
  } catch { return '' } finally { if (fd !== undefined) closeSync(fd) }
}
function rows(text: string): any[] {
  return text.split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
}

/** Only native USER records count, never an assistant/tool quoting a message. */
export function codexUserRecordCarries(r: any, message: string): boolean {
  if (r?.type !== 'response_item' || r.payload?.type !== 'message' || r.payload.role !== 'user') return false
  return Array.isArray(r.payload.content) && r.payload.content.some((c: any) => c?.type === 'input_text' && typeof c.text === 'string' && normalize(c.text) === normalize(message))
}

// Only the observation concurrent with the final readiness capture can
// authorize a pin. A slow probe cannot delay paste or mutate durable custody.
export async function captureWithRollout<T>(capture: () => Promise<T>, pid: number | undefined, home: string, cwd: string) {
  const state = capture()
  let pin: { rollout: string; rolloutKey: string; rolloutId: string } | undefined
  let closed = false
  let probe
  try {
    if (pid) probe = execFile('/usr/sbin/lsof', ['-Fn', '-a', '-p', String(pid)], { timeout: 1000, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (closed || error || stderr.trim() || !stdout.endsWith('\n')) return
        try {
          const prefix = 'n' + join(canonical(home), 'sessions') + '/'
          const files = [...new Set(stdout.split('\n').filter(l => l.startsWith(prefix) && l.endsWith('.jsonl')))]
          if (files.length !== 1) return
          const rollout = files[0]!.slice(1)
          const rolloutKey = fileKey(statSync(rollout))
          const meta = JSON.parse(readFirstLine(rollout) ?? '{}')
          if (meta?.type !== 'session_meta' || !meta.payload?.id || typeof meta.payload.id !== 'string'
            || typeof meta.payload.cwd !== 'string' || canonical(meta.payload.cwd) !== canonical(cwd)) return
          pin = { rollout, rolloutKey, rolloutId: meta.payload.id }
        } catch { /* unbound */ }
      })
  } catch { /* missing lsof is not a delivery refusal */ }
  try { return { state: await state, pin } } finally {
    closed = true
    if (probe && probe.exitCode === null && !probe.killed) probe.kill()
  }
}

/** Snapshot offsets BEFORE paste. A later session file is included from zero (fresh rollouts are lazy). */
export function codexReceiptBaseline(home: string, cwd: string, message: string, saved?: ReceiptSnapshot, rollout = saved?.rollout) {
  const root = join(home, 'sessions'), target = canonical(cwd)
  const candidates = (): string[] => {
    if (rollout) {
      try {
        if (saved?.rolloutKey && fileKey(statSync(rollout)) !== saved.rolloutKey) return []
        if (saved?.rolloutId && JSON.parse(readFirstLine(rollout) ?? '{}')?.payload?.id !== saved.rolloutId) return []
        return canonical(codexSessionCwd(rollout) ?? '') === target ? [rollout] : []
      } catch { return [] }
    }
    const out: string[] = []
    const visit = (dir: string) => {
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = join(dir, e.name)
        if (e.isDirectory()) visit(p)
        else if (e.name.endsWith('.jsonl') && canonical(codexSessionCwd(p) ?? '') === target) out.push(p)
      }
    }
    visit(root); return out
  }
  const offsets = new Map(saved?.offsets ?? candidates().map(p => [p, size(p)] as [string, number]))
  const history = join(home, 'history.jsonl'), historyOffset = saved?.historyOffset ?? size(history)
  // Cold rollouts can be created after paste. Never infer ownership from
  // cwd/mtime; use the post-baseline full submission to identify the thread.
  function submissionIds() {
    return new Set(rows(tail(history, historyOffset))
      .filter(r => typeof r?.text === 'string' && normalize(r.text) === normalize(message))
      .map(r => r.session_id))
  }
  function submittedFile() {
    const ids = submissionIds()
    const [id] = ids
    if (ids.size !== 1 || typeof id !== 'string' || !id) return
    const files = candidates().filter(p => {
      if (!p.endsWith(`-${id}.jsonl`)) return false
      try { return JSON.parse(readFirstLine(p) ?? '{}')?.payload?.id === id } catch { return false }
    })
    return files.length === 1 ? files[0] : undefined
  }
  return {
    snapshot: { rollout, rolloutKey: saved?.rolloutKey, rolloutId: saved?.rolloutId, offsets: [...offsets.entries()], historyOffset },
    landed: () => {
      if (saved?.rolloutId) {
        const ids = submissionIds()
        if (ids.size && (ids.size !== 1 || !ids.has(saved.rolloutId))) return false
      }
      const p = rollout ? candidates()[0] : submittedFile()
      return !!p && rows(tail(p, offsets.get(p) ?? 0, saved?.rolloutKey)).some(r => codexUserRecordCarries(r, message))
    },
    // History alone is not a receipt; the live queue path also requires native UI evidence.
    submitted: () => !!submittedFile(),
  }
}

export function codexDeliveryBlocker(text: string): string | null {
  return text.includes('This conversation is open in another app') && /(?:r to retry|press R to continue here)/.test(text)
    ? 'Codex thread is open in another app (read-only); close the other owner and retry resume (r)' : null
}

export function codexQueueCarries(state: CodexInputState, message: string): boolean {
  if (state.composerOccupied || codexDeliveryBlocker(state.text)) return false
  const composer = [...state.text.matchAll(/^\s*›[^\n]*$/gm)].at(-1)
  if (!composer || composer.index === undefined) return false
  // Match only the native queue area ABOVE the last composer, not transcript history or a draft.
  const above = state.text.slice(0, composer.index)
  const section = [...above.matchAll(/^(?:\s*•\s*)?(?:Messages to be submitted after next tool call|Messages to be submitted at end of turn|Queued follow-up inputs)[^\n]*$/gm)].at(-1)
  if (!section || section.index === undefined) return false
  const header = message.split('\n')[0]!
  if (!/^<iap\s/.test(header) || !header.endsWith('>')) return false
  return flat(above.slice(section.index).replace(/↳\s*/g, '')).includes(flat(header))
}

function ownDraft(state: CodexInputState, message: string): boolean {
  if (!state.composerOccupied || codexDeliveryBlocker(state.text)) return false
  const composer = [...state.text.matchAll(/^\s*›\s*(.*)$/gm)].at(-1)
  if (!composer) return false
  const folded = `[Pasted Content ${[...message].length} chars]`
  return composer[1]?.trim() === folded || (composer.index !== undefined && flat(state.text.slice(composer.index + composer[0].indexOf('›') + 1)).includes(flat(message)))
}

export interface CodexDeliveryIO {
  inputWait?: (stats: NonNullable<AcceptanceRecord['inputWait']>) => void
  beforeSend?: () => void
  state: () => Promise<CodexInputState | null>
  send: () => Promise<DeliverResult>
  resubmit: () => Promise<DeliverResult>
  landed: () => boolean
  submitted: () => boolean
  sameHost: () => boolean
  attached: () => boolean
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  graceMs?: number
}

export async function confirmCodexDelivery(message: string, io: CodexDeliveryIO): Promise<DeliverResult> {
  const now = io.now ?? (() => performance.now()), sleep = io.sleep ?? (ms => Bun.sleep(ms))
  // The host snapshot itself can time out (1.5 s). Re-read in this serialized
  // delivery only; never retry the transaction or move a paste to another host.
  const started = now(), until = started + 6000
  let first = '', firstMs = 0, captures = 0
  const report = (last: string) => {
    const elapsedMs = Math.round(now() - started)
    io.inputWait?.({ first, last, captures, firstMs, elapsedMs })
    return `first=${first} firstMs=${firstMs} last=${last} captures=${captures} elapsedMs=${elapsedMs}`
  }
  const refuse = (cause: string, reason = 'Codex input surface not ready before paste') =>
    ({ ok: false, inputStarted: false as const, error: `${reason} (${report(cause)})` })
  for (;;) {
    if (captures && !io.sameHost()) return refuse('hosting-changed', 'Codex hosting changed before delivery')
    const before = await io.state()
    captures++
    const blocked = before && codexDeliveryBlocker(before.text)
    const cause = !before ? 'no-snapshot' : blocked ? 'read-only' : before.composerOccupied ? 'occupied'
      : codexInputObstacle(before.text)
    if (captures === 1) { first = cause ?? 'ready'; firstMs = Math.round(now() - started) }
    if (!io.sameHost()) return refuse('hosting-changed', 'Codex hosting changed before delivery')
    if (blocked) return refuse('read-only', blocked)
    if (cause === 'occupied' || cause === 'continue-modal' || cause === 'selection') return refuse(cause)
    if (!cause) {
      if (captures > 1) report('ready')
      break
    }
    if (now() >= until) return refuse(cause)
    // captureHostState itself briefly sets .attached via same-size resize.
    // Let that capture disconnect before deciding whether a viewer remains.
    await sleep(150)
    if (io.attached()) return refuse('attached')
    if (now() >= until) return refuse(cause)
  }
  io.beforeSend?.()
  const sent = await io.send()
  if (!sent.ok && sent.inputStarted === false) return sent
  if (!sent.ok) return { ok: true, acceptance: 'pending', error: sent.error }
  const deadline = now() + (io.graceMs ?? 4000)
  let retryAt = now() + 1500
  while (true) {
    if (!io.sameHost()) return { ok: true, acceptance: 'pending', error: 'Codex hosting changed during acceptance check' }
    if (io.landed()) return { ok: true }
    const state = await io.state()
    const blocker = state && codexDeliveryBlocker(state.text)
    // Input may have been accepted while capture awaited its snapshot; always reconcile again
    // before interpreting a blocker or the deadline (the −0.8s production false failure).
    if (!io.sameHost()) return { ok: true, acceptance: 'pending', error: 'Codex hosting changed during capture' }
    if (io.landed()) return { ok: true }
    if (blocker) return { ok: true, acceptance: 'pending', error: blocker }
    if (state && io.submitted() && codexQueueCarries(state, message)) return { ok: true }
    if (now() >= deadline) break
    // No blind CR into arbitrary modals or a human draft. Retry only this still-visible paste.
    if (state && now() >= retryAt && !io.attached() && ownDraft(state, message)) {
      const retried = await io.resubmit()
      if (!retried.ok) return { ok: true, acceptance: 'pending', error: retried.error }
      retryAt = now() + 1500
    }
    await sleep(100)
  }
  return { ok: true, acceptance: 'pending', error: 'Codex acceptance pending: native receipt not yet available; core owns resolution, do not resend' }
}

export async function deliverCodexToHost(runDir: string, identity: string, message: string, env: NodeJS.ProcessEnv, deliveryOrigin?: DeliveryOrigin, valid?: () => boolean): Promise<DeliverResult> {
  let record: AcceptanceRecord | undefined
  try {
    const token = readFileSync(pidPath(runDir, identity), 'utf8')
    const spec = JSON.parse(readFileSync(servePath(runDir, identity), 'utf8'))
    const sameHost = () => { try { return readFileSync(pidPath(runDir, identity), 'utf8') === token } catch { return false } }
    const attached = () => existsSync(join(runDir, `${identity}.attached`))
    // An already attached viewer with an empty composer is supported by
    // normal delivery. Never extend that permission across a deferred paste.
    const initiallyAttached = attached()
    const safeInput = () => sameHost() && (!attached() || (initiallyAttached && !record?.inputWait))
    const home = spec.env?.CODEX_HOME || env.CODEX_HOME || (spec.env?.HOME || env.HOME ? join(spec.env?.HOME || env.HOME, '.codex') : undefined)
    if (!home || typeof spec.cwd !== 'string') return { ok: false, inputStarted: false, error: 'Codex receipt paths unavailable' }
    // On the first native submit use the router's original delivery ID. On a
    // redispatch an existing native receipt must never be overwritten.
    const original = deliveryOrigin?.deliveryId
    const id = isDeliveryUuid(original) && !existsSync(acceptancePath(runDir, original)) ? original : randomUUID()
    // Preserve the routed envelope verbatim (inflight/provenance readers still find it), while
    // preventing a recurring compact time-only envelope from confirming another day's input.
    message += `\n[iapeer deliveryId=${id}]`
    const parent = Number(token.trim().split(/\s/)[0])
    const children = spawnSync('pgrep', ['-P', String(parent)], { encoding: 'utf8' }).stdout?.trim().split(/\s+/).map(Number).filter(n => n > 0) ?? []
    let receipt = codexReceiptBaseline(home, spec.cwd, message)
    let inputSeq: number | undefined
    let retries = 0
    let pin: Pick<ReceiptSnapshot, 'rollout' | 'rolloutKey' | 'rolloutId'> | undefined
    record = { id, identity, token, home, cwd: spec.cwd, message, deliveryOrigin, snapshot: receipt.snapshot,
      nativeProcesses: children.map(pid => ({ pid, token: pidStartToken(pid) })),
      embeddedNative: Array.isArray(spec.argv) && spec.argv.includes('--no-daemon'),
      createdAt: Date.now(), updatedAt: Date.now(), writerPid: process.pid, writerToken: pidStartToken(process.pid), status: 'prepared' }
    // If durable custody cannot be written, abort BEFORE any paste. Thereafter an exception is
    // unknown, never a retryable refusal. Recovery reconciles even a crash during send.
    writeAcceptance(runDir, record)
    const result = await confirmCodexDelivery(message, {
      landed: () => receipt.landed(),
      submitted: () => receipt.submitted(),
      inputWait: stats => { record!.inputWait = stats },
      beforeSend: () => {
        if (pin) {
          Object.assign(record!.snapshot, pin)
          receipt = codexReceiptBaseline(home, spec.cwd, message, record!.snapshot)
        }
        record!.status = 'sending'; writeAcceptance(runDir, record!)
      },
      state: async () => {
        const capture = () => captureHostState(runDir, identity)
        if (record!.status !== 'prepared') return capture()
        const observed = await captureWithRollout(capture, children.length === 1 ? children[0] : undefined, home, spec.cwd)
        pin = observed.pin
        inputSeq = observed.state?.inputSeq
        return observed.state
      },
      send: () => deliverToHost(runDir, identity, message, { inputSeq, canSubmit: safeInput, valid: () =>
        (!deliveryOrigin?.untilMs || Date.now() < deliveryOrigin.untilMs) &&
        (deliveryOrigin?.origin !== 'notifier.monitor' || !!valid) && (!valid || valid()) && safeInput() }),
      resubmit: () => sendControlToHost(runDir, identity, [Buffer.from('\r')], {
        // Paste + CR each advanced the original revision once. Never rebase
        // an Enter retry on a later observation of someone else's input.
        inputSeq: inputSeq === undefined ? undefined : inputSeq + 2 + retries++,
        valid: () => sameHost() && !attached(),
      }),
      sameHost, attached,
    })
    record.status = result.acceptance === 'pending' ? 'pending' : result.ok ? 'delivered' : 'rejected'
    record.managed = result.acceptance === 'pending'
    record.reason = result.error; record.updatedAt = Date.now()
    writeAcceptance(runDir, record)
    return { ...result, deliveryId: record.id }
  } catch (e) {
    // The write-ahead record is enough for restart recovery even if its final update failed.
    if (record && existsSync(join(runDir, 'acceptance', `${record.id}.json`))) {
      if (record.status === 'prepared') {
        record.status = 'rejected'; record.managed = false; record.reason = `failed before paste: ${String(e)}`
        try { writeAcceptance(runDir, record) } catch { /* durable prepared checkpoint proves no paste */ }
        return { ok: false, inputStarted: false, deliveryId: record.id, error: record.reason }
      }
      record.status = 'pending'; record.managed = true
      record.reason = `Codex acceptance pending: ${String(e)}`; record.updatedAt = Date.now()
      try { writeAcceptance(runDir, record) } catch { /* sending recovery escalates even if this writer stays alive */ }
      return { ok: true, acceptance: 'pending', deliveryId: record.id, error: record.reason }
    }
    return { ok: false, ...(!record || record.status === 'prepared' ? { inputStarted: false as const } : {}), error: `Codex acceptance check failed before send: ${String(e)}` }
  }
}
