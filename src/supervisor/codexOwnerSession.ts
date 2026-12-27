// State machine for the remote PTY's ordered WebSocket. Never pick a thread
// by cwd, loaded/list, thread/read, the last event or a guessed default.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isWebClient } from '../dialog/inputId.ts'
import { verifiedBinding, type BindingWriter } from '../dialog/binding.ts'
import type { DialogBinding, DialogDispatch, DialogReply } from '../dialog/types.ts'
import { threadId, type splitOwnerArgs } from './codexOwnerArgs.ts'
import { clientFrame, type RpcMessage } from './codexOwnerWire.ts'

type Id = string | number
type Selection = { id: Id; method: string; requested?: string }
type Plan = ReturnType<typeof splitOwnerArgs>
type Reply = (response: DialogReply) => void
const PRIVATE = 'iap-dialog:'
const uncertain = (reason: string): DialogReply => ({state: 'uncertain', reason})

export class CodexOwnerSession {
  private selecting?: Selection
  // This is a candidate, not a pin. Only an explicit selection error AND a
  // subsequent accepted user turn from this very TUI can re-prove the root.
  private previous?: DialogBinding
  private confirming?: Id
  private first = true
  private fresh = true
  // 0.180.0 caches subagent views after TUI thread/resume. Subsequent
  // switches may be entirely client-local (no selecting RPC), even after
  // returning to Main. Do not allow unattended PTY paste or Web dispatch
  // again in this hosting. Spawning a child or reading it isn't a switch.
  private cachedChild = false
  private helpers = new Set<Id>()
  private helperThreads = new Set<string>()
  private pending?: { id: string; result: (msg: RpcMessage) => DialogReply; finish: Reply }
  private serverRequests = new Set<Id>()
  private local = new Set<Id>()
  private active?: string
  private state = ''
  private flagged = false

  constructor(readonly binding: Pick<BindingWriter, 'current' | 'select' | 'clear' | 'refresh'> &
              Partial<Pick<BindingWriter, 'suspendChild'>>,
              private plan: Plan, private cwd: string,
              private peers: () => {ownerPid: number; tuiPid: number}) {}

  get blocked() {
    return !!(this.pending || this.selecting || this.local.size || this.serverRequests.size || this.flagged)
  }

  private invalidate() {
    this.previous = this.confirming = undefined
    this.local.clear()
    this.active = undefined
    this.state = ''
    this.flagged = false
    this.binding.clear()
  }

  close() {
    this.pending?.finish(uncertain('Codex connection closed'))
    this.invalidate()
  }

  private status(s: RpcMessage | undefined) {
    this.state = s?.type ?? ''
    this.flagged = !!s?.activeFlags?.length
    if (this.state === 'idle') this.active = undefined
  }

  // Called before the first byte of the corresponding request is forwarded.
  fromTui(m: RpcMessage): boolean {
    const {id, method, params: p = {}} = m
    if (method == null) {
      this.serverRequests.delete(id)
      return true
    }
    if (typeof id === 'string' && id.startsWith(PRIVATE)) throw Error('reserved Codex RPC id')
    if (method === 'thread/start' && p.ephemeral === true && p.threadSource === 'thread_title') {
      this.helpers.add(id)
    } else if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
      if (method !== 'thread/start' || !this.first || this.selecting) this.fresh = false
      const old = this.binding.current
      this.invalidate()
      if (this.selecting?.id === id || (typeof id !== 'string' && !Number.isSafeInteger(id)))
        throw Error('ambiguous Codex selection')
      // A newer request supersedes the old one, even when their replies
      // arrive out of order. Never roll back merely because a reply was late.
      if (method !== 'thread/fork') this.previous = old
      this.selecting = {id, method, requested: p.threadId}
    } else if ((this.binding.current || this.previous) && !this.helperThreads.has(p.threadId)) {
      const current = (this.binding.current ?? this.previous)!.threadId
      if (method === 'turn/start' || method === 'turn/steer' || method === 'thread/queue/add') {
        this.fresh = false
        // A switch not observed via thread/start or thread/resume is not proof
        // of another selection. Stop targeting the previous root, too.
        if (current !== p.threadId) this.invalidate()
        else if (this.binding.current) this.local.add(id)
        else if (!this.selecting && this.confirming == null && id != null &&
                 method === 'turn/start' && p.turnTrigger === 'user' &&
                 threadId(p.clientUserMessageId) && !isWebClient(p.clientUserMessageId) &&
                 p.parentTurnId == null && p.rootTurnId == null && p.cwd == null &&
                 p.runtimeWorkspaceRoots == null && p.approvalPolicy == null &&
                 p.approvalsReviewer == null && p.sandboxPolicy == null && p.permissions == null)
          this.confirming = id
        else this.invalidate()
      }
      if (current === p.threadId && ['thread/unsubscribe','thread/archive','thread/rollback'].includes(method))
        this.invalidate()
    }
    return true
  }

  private select(m: RpcMessage, selection: Selection) {
    this.selecting = undefined
    if (m.error && !m.result && this.previous) {
      console.warn('[supervisor] Codex selection failed; awaiting TUI confirmation')
      return
    }
    this.previous = undefined
    const r = m.result, t = r?.thread
    const resume = selection.method === 'thread/resume'
    const expected = this.first && this.plan.resume
    if (resume && t && !m.error && selection.requested === t.id &&
        (t.threadSource === 'subagent' || t.source?.subAgent || t.parentThreadId != null))
      this.cachedChild = true
    if (this.cachedChild) {
      this.binding.suspendChild?.()
      console.warn('[supervisor] Codex subagent view cached; automatic input disabled until restart')
      return
    }
    if (!t || m.error || selection.method === 'thread/fork' ||
        (resume && t.id !== selection.requested) || (expected && (!resume || t.id !== expected)) ||
        !threadId(t.id) || t.id !== t.sessionId || t.cwd !== this.cwd || !t.path ||
        t.ephemeral !== false || t.parentThreadId !== null || t.forkedFromId !== null ||
        t.threadSource !== 'user' || t.canAcceptDirectInput !== true || t.historyMode !== 'paginated' ||
        (t.source !== 'vscode' && !(resume && t.source === 'cli')) || t.originator !== 'codex-tui') {
      console.warn('[supervisor] unverified Codex selection; native dispatch disabled')
      return
    }
    if (!this.plan.policyMatches(r)) throw Error('Codex owner permission mismatch')
    this.first = false
    this.active = undefined
    this.status(t.status)
    this.binding.select({threadId: t.id, path: t.path, ...this.peers()})
  }

  fromOwner(m: RpcMessage): boolean {
    const {id, method, params: p = {}} = m
    if (method == null) {
      if (typeof id === 'string' && id.startsWith(PRIVATE)) {
        if (this.pending?.id === id) this.pending.finish(this.pending.result(m))
        return false // Never forward a late private reply to the TUI.
      }
      if (this.helpers.delete(id)) {
        const t = m.result?.thread
        if (t?.ephemeral === true && t.threadSource === 'thread_title' && threadId(t.id))
          this.helperThreads.add(t.id)
      } else if (this.selecting && this.selecting.id === id) this.select(m, this.selecting)
      else if (this.previous && this.confirming != null && this.confirming === id) {
        const old = this.previous
        this.confirming = this.previous = undefined
        if (!m.error && threadId(m.result?.turn?.id) && (!old.fileKey || verifiedBinding(old))) {
          this.binding.select({threadId:old.threadId, path:old.path, ...this.peers()})
          this.active = m.result.turn.id
          this.state = 'active'
        }
      }
      this.local.delete(id)
      return true
    }
    if (id != null) this.serverRequests.add(id)
    if (method === 'serverRequest/resolved') this.serverRequests.delete(p.requestId)
    if (!p.threadId || p.threadId !== (this.binding.current ?? this.previous)?.threadId) return true
    switch (method) {
      case 'thread/status/changed': this.status(p.status); break
      case 'turn/started': this.fresh = false; this.state = 'active'; this.active = p.turn?.id; break
      case 'turn/completed':
        if (this.active === p.turn?.id) this.active = undefined
        break
      case 'thread/settings/updated': {
        const s = p.threadSettings
        if (!s || s.cwd !== this.cwd || !this.plan.policyMatches({...s, sandbox: s.sandboxPolicy}))
          this.invalidate()
        break
      }
      case 'thread/closed': case 'thread/archived': this.invalidate(); break
    }
    return true
  }

  /** Compare pin + select method + write without yielding the event loop.
   * A refusal is possible only until the write boundary. Even an RPC error
   * thereafter is uncertain; the native client id isn't an idempotency key. */
  dispatch(req: DialogDispatch, write: (buf: Buffer) => void, reply: Reply) {
    const refuse = (reason: string) => reply({state:'refused', reason})
    if (!req || !isWebClient(req.clientUserMessageId) || typeof req.text !== 'string' ||
        !req.text.trim() || /\p{Cs}/u.test(req.text) || typeof req.queue !== 'boolean' ||
        (req.freshOnly !== undefined && req.freshOnly !== true))
      return refuse('invalid Codex input')
    if (this.blocked) return refuse('Codex input or approval pending')
    this.binding.refresh()
    const b = this.binding.current
    if (!b || req.generation !== b.generation || req.epoch !== b.epoch || req.threadId !== b.threadId)
      return refuse('Codex selection changed')
    if (req.freshOnly && (!this.fresh || req.queue || this.state !== 'idle' ||
                         b.from !== 0 || b.observedTo !== 0))
      return refuse('Codex parent no longer pristine')
    const active = this.active
    if (this.state !== 'idle' && (this.state !== 'active' || !threadId(active)))
      return refuse('Codex turn state not proven')
    const method = req.queue ? 'thread/queue/add' : active ? 'turn/steer' : 'turn/start'
    const input = [{type:'text', text:req.text, text_elements:[]}]
    const params = {threadId:b.threadId, clientUserMessageId:req.clientUserMessageId, input,
      ...(active && !req.queue ? {expectedTurnId:active} : {})}
    const id = PRIVATE + randomUUID()
    const bytes = clientFrame({id, method, params})
    const result = (m: RpcMessage): DialogReply => {
      if (m.error) return uncertain('Codex RPC error')
      if (req.queue) {
        const q = m.result?.queuedSubmission
        if (threadId(q?.id) && q.clientUserMessageId === req.clientUserMessageId && isDeepStrictEqual(q.input, input))
          return {state:'queued', queueId:q.id}
      } else {
        const turnId = active ? m.result?.turnId : m.result?.turn?.id
        if (threadId(turnId) && (!active || active === turnId)) {
          if (this.binding.current?.epoch === b.epoch && !active) {
            this.state = 'active'
            this.active = turnId
          }
          return {state:'accepted', turnId}
        }
      }
      return uncertain('unexpected Codex acknowledgement')
    }
    const finish = (response: DialogReply) => {
      if (this.pending?.id !== id) return
      clearTimeout(timer)
      this.pending = undefined
      reply(response)
    }
    const timer = setTimeout(() => finish(uncertain('Codex acknowledgement timed out')), 5000)
    this.pending = {id, result, finish}
    this.fresh = false
    try { write(bytes) } catch { finish(uncertain('Codex write failed')) }
  }
}
