import { lastCodexPrompt } from '../launch/codexReadiness.ts'
import { existsSync, readFileSync } from 'node:fs'
import { frame, FRAME_VIEWPORT, VIEWPORT_CAPABILITY, FRAME_DATA, FRAME_RESIZE, makeFramer, sizePayload } from './protocol.ts'
import { attachedPath, inputProtocolPath, readGeometry, sockPath } from './paths.ts'

/** Read the running host's OWN emulator, never the shared cross-session pane-log.
 * Legacy hosts already implement same-size attach: no resize or input is sent to the child. */
export async function captureHostViewport(runDir: string, session: string): Promise<string | null> {
  return (await readState(runDir, session))?.text ?? null
}

/** One consistent emulator snapshot, including styled composer occupancy (dim ghost text is empty). */
export async function captureHostState(runDir: string, session: string): Promise<{ text: string; composerOccupied: boolean; inputSeq?: number } | null> {
  const first = await readState(runDir, session)
  if (!first || first.inputSeq === undefined || first.doublePrompt === true) return first
  const prompt = lastCodexPrompt(first.text)
  if (prompt?.[1] !== '»') return first
  // Pre-upgrade viewport-v1 supervisors derive occupancy from › only.
  // Re-evaluate style locally without dropping the native input fence.
  const styled = await readState(runDir, session, 'styled')
  if (!styled || lastCodexPrompt(styled.text)?.[0] !== prompt[0]) return null
  const last = await readState(runDir, session, 'direct')
  if (!last || last.inputSeq !== first.inputSeq || lastCodexPrompt(last.text)?.[0] !== prompt[0]) return null
  return { ...last, composerOccupied: styled.composerOccupied }
}

type Snapshot = { text: string; composerOccupied: boolean; inputSeq?: number; doublePrompt?: boolean }
async function readState(runDir: string, session: string, mode?: 'styled' | 'direct'): Promise<Snapshot | null> {
  let direct = false
  if (session.startsWith('codex-') && !existsSync(attachedPath(runDir, session))) {
    try { direct = readFileSync(inputProtocolPath(runDir, session), 'utf8').split('\n').includes(VIEWPORT_CAPABILITY) }
    catch { /* legacy host */ }
  }
  if (mode && !direct) return null
  if (mode === 'styled') direct = false
  const geometry = readGeometry(runDir, session)
  if (!geometry) return null
  const { cols, rows } = geometry
  const bytes = await new Promise<Buffer | null>(resolve => {
    let conn: Awaited<ReturnType<typeof Bun.connect>> | undefined
    const chunks: Buffer[] = []
    let settled = false
    let quiet: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(quiet)
      conn?.end()
      resolve(chunks.length ? Buffer.concat(chunks) : null)
    }
    const deadline = setTimeout(finish, 1500)
    const consume = makeFramer((type, payload) => {
      if (direct) {
        if (type === FRAME_VIEWPORT) chunks.push(payload)
        finish()
        return
      }
      if (type !== FRAME_DATA) return
      chunks.push(Buffer.from(payload))
      clearTimeout(quiet)
      quiet = setTimeout(finish, 80)
    })
    Bun.connect({ unix: sockPath(runDir, session), socket: {
      open(s) { s.write(direct ? frame(FRAME_VIEWPORT, '') : frame(FRAME_RESIZE, sizePayload(cols, rows))) },
      data(_s, data) { consume(data) }, close() { finish() }, error() { finish() }, connectError() { finish() },
    } }).then(s => { conn = s; if (settled) s.end() }).catch(finish)
  })
  if (!bytes) return null
  if (direct) {
    try {
      const state = JSON.parse(bytes.toString('utf8'))
      return typeof state?.text === 'string' && typeof state.composerOccupied === 'boolean'
        && Number.isSafeInteger(state.inputSeq) && state.inputSeq >= 0 ? state : null
    } catch { return null }
  }
  const { Terminal } = await import('@xterm/headless')
  const { modelToPlainText, composerOccupancyFromModel } = await import('./render.ts')
  const term = new Terminal({ cols, rows, allowProposedApi: true })
  try {
    await new Promise<void>(r => term.write(bytes, r))
    return { text: modelToPlainText(term, cols, rows), composerOccupied: composerOccupancyFromModel(term, cols, rows, session.split('-')[0]!) }
  } finally { term.dispose() }
}
