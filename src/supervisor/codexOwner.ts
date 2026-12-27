import { existsSync, lstatSync, statSync, mkdtempSync, readlinkSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BindingWriter } from '../dialog/binding.ts'
import { ServiceFence } from '../dialog/service.ts'
import type { DialogDispatch, DialogReply } from '../dialog/types.ts'
import { approvalModeOf, readPeerProfile } from '../identity/index.ts'
import { BackpressureWriter } from './protocol.ts'
import { pidStartToken, readPidFile } from './paths.ts'
import { splitOwnerArgs } from './codexOwnerArgs.ts'
import { CodexOwnerSession } from './codexOwnerSession.ts'
import { CodexWire, CodexWireClose, hasPeer, MAX_WIRE } from './codexOwnerWire.ts'
import { cleanOwnerDir } from './codexOwnerGuard.ts'
import { OwnerTree } from './codexOwnerTree.ts'

type Socket = Bun.Socket<unknown>
interface Options {
  argv: string[]
  cwd: string
  runDir: string
  env: Record<string, string>
  session: string
  failed: () => void
}

function writer(sock: Socket) {
  const w = new BackpressureWriter(b => sock.write(b))
  return {
    send(raw: Buffer) {
      if (!w.send(raw) || w.queuedBytes > 2 * MAX_WIRE) throw Error('Codex WS stalled')
    },
    drain() { if (!w.flush()) throw Error('Codex WS drain failed') },
  }
}

function launchGuard(dir: string, argv: string[], cwd: string, env: Record<string, string>) {
  const path = fileURLToPath(new URL('./index.ts', import.meta.url))
  const mode = path.includes('$bunfs') ? 'supervisor' : path
  return Bun.spawn([process.execPath, mode, 'codex-owner-guard', dir, ...argv], {
    cwd, env, stdin:'pipe', stdout:'ignore', stderr:'inherit',
  })
}

/** One app-server, one authenticated PTY child, one ordered native WS.
 * No TCP listen/connect, secondary writer, resume/takeover or HTTP fallback.
 * Socket names are per launch, not per personality (even during a restart). */
export function startCodexOwner(o: Options) {
  const {env, cwd, runDir, session} = o
  const profile = readPeerProfile(cwd)
  if (process.platform !== 'darwin' || !profile || session !== 'codex-' + profile.personality ||
      env.PEER_IDENTITY !== session || !env.IAPEER_HOST_TOKEN || !(env.CODEX_HOME || env.HOME))
    throw Error('unverified Codex launch identity')
  const home = env.CODEX_HOME || join(env.HOME, '.codex')
  const binding = new BindingWriter(runDir, session, cwd, home)
  const root = realpathSync(runDir)
  // macOS sockaddr_un.sun_path holds 104 bytes including NUL.
  const dir = mkdtempSync(join(Buffer.byteLength(root) > 85 ? '/private/tmp' : root, '.w29-'))
  const endpoint = join(dir,'s')
  let guard: ReturnType<typeof launchGuard> | undefined
  let ownerTree: OwnerTree | undefined
  let releaseSocket: (() => void) | undefined
  let relay: Bun.SocketListener<unknown> | undefined
  let app: Socket | undefined, ui: Socket | undefined
  let state: CodexOwnerSession | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let grace: ReturnType<typeof setTimeout> | undefined
  let closed = false

  function close() {
    clearTimeout(grace)
    if (!closed) {
      closed = true
      clearInterval(poll)
      try { state?.close() } catch { console.warn('[supervisor] cannot seal dialog binding') }
      relay?.stop(true)
      app?.terminate()
      if (guard) guard.stdin.end()
      else cleanOwnerDir(dir)
    }
    return guard?.exited
  }

  function failed() {
    if (closed) return
    close()
    o.failed()
  }

  try {
    const plan = splitOwnerArgs(o.argv, cwd, approvalModeOf(profile), dir)
    guard = launchGuard(dir, plan.server, cwd, env)
    void guard.exited.then(() => {
      ownerTree?.stopOrphan()
      releaseSocket?.()
      cleanOwnerDir(dir)
      failed()
    })
    // Only the dedicated supervisor process waits here, before spawning its
    // terminal. No readiness or pidfile is published during this window.
    const until = Date.now() + 3500
    while (!existsSync(endpoint) && Date.now() < until && guard.exitCode == null) Bun.sleepSync(15)
    const server = readPidFile(dir, 'owner')
    // Stock Codex publishes a symlink to a generation-specific Unix socket.
    // The actual connected peer PID is checked again before the upgrade.
    if (!server?.token || !statSync(endpoint).isSocket() || pidStartToken(server.pid) !== server.token)
      throw Error('Codex owner did not start')
    ownerTree = new OwnerTree(server.pid, guard.pid)
    let tuiPid = 0
    const selected = state = new CodexOwnerSession(binding, plan, cwd, () => ({ownerPid:server.pid, tuiPid}))
    const service = new ServiceFence(runDir)
    let toOwner: ReturnType<typeof writer> | undefined, toTui: ReturnType<typeof writer> | undefined
    let initial: Buffer[] = []
    const input = new CodexWire(true, b => {
      if (toOwner) toOwner.send(b)
      else if (initial.length < 8) initial.push(b)
      else throw Error('unexpected data before Codex upgrade')
    }, m => {
      service.beforeForward(binding.current,m)
      return selected.fromTui(m)
    })
    const output = new CodexWire(false, b => toTui!.send(b), m => selected.fromOwner(m))
    const receive = (wire: CodexWire, data: Buffer) => {
      try { wire.receive(data) }
      catch (err) {
        if (!closed && wire === input && err instanceof CodexWireClose) {
          // /exit: seal input and stop the owner immediately, but let the PTY
          // reap callback record the actual TUI status/signal. A disconnected
          // child that does not exit is still forcibly retired.
          close()
          grace = setTimeout(o.failed, 1000)
          return
        }
        console.warn('[supervisor] Codex relay stopped:', err instanceof Error && !(err instanceof SyntaxError) ? err.message : 'protocol error')
        failed()
      }
    }
    relay = Bun.listen({
      unix: join(dir,'t'), socket: {
        open(s) {
          if (closed || ui || !hasPeer(s, tuiPid)) { s.terminate(); return }
          ui = s
          toTui = writer(s)
          void Bun.connect({unix:endpoint, socket: {
            open(upstream) {
              if (closed || !hasPeer(upstream, server.pid) || pidStartToken(server.pid) !== server.token) {
                upstream.terminate()
                failed()
                return
              }
              app = upstream
              // 0.180 uses a private, hashed socket behind a symlink. After
              // SIGKILL the app cannot unlink it itself. Only the inode seen
              // on a PID-authenticated connection is eligible for cleanup.
              try {
                const native = readlinkSync(endpoint)
                const stat = lstatSync(native)
                const base = '/private/tmp/codex-daemon-' + process.getuid?.() + '/'
                if (native.startsWith(base) && /^[a-f0-9]{64}$/.test(native.slice(base.length)) && stat.isSocket()) {
                  releaseSocket = () => {
                    try {
                      const st = lstatSync(native)
                      if (st.isSocket() && st.dev === stat.dev && st.ino === stat.ino) unlinkSync(native)
                    } catch { /* clean server shutdown removes its own socket */ }
                  }
                }
              } catch { /* no external symlink to clean up */ }
              toOwner = writer(upstream)
              try { for (const b of initial) toOwner.send(b) } catch { failed() }
              initial = []
            },
            data(_s, bytes) { receive(output, bytes) },
            drain() { try { toOwner?.drain() } catch { failed() } },
            close: failed, error: failed, connectError: failed,
          }}).catch(failed)
        },
        data(s, bytes) { if (s === ui) receive(input, bytes) },
        drain(s) { if (s === ui) try { toTui?.drain() } catch { failed() } },
        close(s) { if (s === ui) failed() },
        error(s) { if (s === ui) failed() },
      },
    })
    poll = setInterval(() => {
      try { binding.refresh() } catch { failed() }
    }, 350)
    return {
      argv: plan.tui,
      bindTui(pid: number) { tuiPid = pid },
      armAssessment(ready: Parameters<ServiceFence['arm']>[1], text:string, sameInput:() => boolean) {
        return !closed && !selected.blocked && service.arm(binding.current,ready,text,sameInput)
      },
      get epoch() { return binding.current?.epoch },
      get blocked() { return closed || !binding.current || selected.blocked || !input.ready || !output.ready },
      dispatch(req: DialogDispatch, beforeWrite: () => void, reply: (r: DialogReply) => void) {
        const owner = toOwner
        if (closed || !owner || !input.ready || !output.ready || !ui || !app ||
            !hasPeer(ui,tuiPid) || !hasPeer(app,server.pid)) {
          reply({state:'refused',reason:'Codex owner unavailable'})
          return
        }
        selected.dispatch(req, b => {
          beforeWrite()
          try { owner.send(b) } catch (e) { failed(); throw e }
        }, reply)
      },
      close,
    }
  } catch (e) {
    close()
    throw e
  }
}
