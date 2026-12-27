import { createConnection } from 'node:net'
import { sockPath } from '../supervisor/paths.ts'
import { frame, FRAME_DIALOG, makeFramer } from '../supervisor/protocol.ts'
import { activeBinding } from './binding.ts'
import type { DialogBinding, DialogDispatch, DialogReply } from './types.ts'

/** A timeout is not permission to retry. Only the addressed supervisor can
 * say that an RPC was rejected before crossing the native input boundary. */
export function dispatchDialog(runDir: string, identity: string, d: DialogDispatch, valid?: () => boolean): Promise<DialogReply> {
  return new Promise(resolve => {
    const s = createConnection(sockPath(runDir, identity))
    let attempted = false, done = false
    const finish = (r: DialogReply) => {
      if (done) return
      done = true
      clearTimeout(timer)
      s.destroy()
      resolve(r)
    }
    const lost = () => finish({ state: attempted ? 'uncertain' : 'refused', reason: 'supervisor-unavailable' })
    const timer = setTimeout(lost, 10000)
    s.on('error',lost).on('close',lost)
    s.on('data',makeFramer((kind, bytes) => {
      if (kind !== FRAME_DIALOG) return lost()
      try {
        const r = JSON.parse(bytes.toString('utf8'))
        if (!['accepted','refused','queued','uncertain'].includes(r.state)) return lost()
        finish(r)
      } catch { lost() }
    }))
    s.on('connect', () => {
      if (done) return
      try { if (valid && !valid()) return finish({state:'refused',reason:'route-changed'}) }
      catch { return lost() }
      attempted = true
      try { s.write(frame(FRAME_DIALOG, JSON.stringify(d))) } catch { lost() }
    })
  })
}

export async function waitDialog(runDir: string, identity: string, timeoutMs = 8000): Promise<DialogBinding> {
  const end = Date.now() + timeoutMs
  do {
    const b = activeBinding(runDir, identity)
    if (b) return b
    await Bun.sleep(45)
  } while (Date.now() < end)
  throw Error('no selected TUI thread')
}
