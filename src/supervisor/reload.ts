import type { DispatchSlot } from '../lifecycle/assessment.ts'
// Input-fence client. Holding the connection owns a short lease; a crash/disconnect releases it.
// Old hosts ignore this frame: timeout means pending-until-natural-restart, NEVER permission to kill.
import { connect } from 'node:net'
import { FRAME_RELOAD, frame, makeFramer } from './protocol.ts'
import { sockPath } from './paths.ts'
import { join } from 'node:path'

export const continuityRetirementPath = (runDir: string, identity: string) => join(runDir, `${identity}.continuity-retired`)

export interface ReloadReply {
  diagnostic?: import('./assessmentReason.ts').FenceCode
  metricDiagnostic?: import('./assessmentReason.ts').MetricCode
  terminalMs?: number
  userMs?: number
  messageID?: string
  contextTokens?: number
  sessionStartedMs?: number
  lastUserID?: string
  ok: boolean
  pending?: boolean
  error?: string
  resumeRef?: string
  inputSeq?: number
  hosting?: string
  nativeFile?: string
  nativeCursor?: { launchID: string; sessionID: string; revision: number; outstandingID?: string }
}
export async function fenceHost(runDir: string, identity: string, selfFresh = false, hasMessage = false, assessment = false): Promise<{
  ready: ReloadReply
  assess: (text: string, slot?: DispatchSlot) => Promise<ReloadReply>
  retire: (transition?: string) => Promise<ReloadReply>
  close: () => void
}> {
  const socket = connect(sockPath(runDir, identity))
  let receive: ((r: ReloadReply) => void) | undefined
  let dead = false
  const consume = makeFramer((type, payload) => {
    if (type !== FRAME_RELOAD) return
    try { receive?.(JSON.parse(payload.toString()) as ReloadReply) }
    catch { receive?.({ ok: false, error: 'malformed fence response' }) }
  })
  socket.on('data', consume)
  const died = () => { dead = true; receive?.({ ok: false, error: 'fence connection closed' }) }
  socket.on('error', died)
  socket.on('close', died)
  const request = (op: string): Promise<ReloadReply> => new Promise(resolve => {
    if (dead) return resolve({ ok: false, error: 'fence connection closed' })
    const timer = setTimeout(() => {
      receive = undefined
      resolve({ ok: false, pending: true, error: 'hosting has no input fence; waiting for its next natural restart' })
    }, 1500)
    receive = r => { clearTimeout(timer); receive = undefined; resolve(r) }
    socket.write(frame(FRAME_RELOAD, op))
  })
  // Only OpenCode needs a distinct native barrier for a busy-message turn.
  // Already-running Claude/Codex supervisors understand the v1 fence verb.
  const selfFreshOp = hasMessage && identity.startsWith('opencode-') ? 'acquire-self-fresh-message' : 'acquire-self-fresh'
  const ready = await request(selfFresh ? selfFreshOp : assessment ? 'acquire-assessment' : 'acquire')
  return {
    ready,
    assess: (text, slot) => request(slot ? 'assess-window:' + JSON.stringify({ text, slot }) : 'assess:' + text),
    retire: transition => request(transition ? `retire-self-fresh:${transition}` : 'retire'),
    close: () => socket.destroy(),
  }
}
