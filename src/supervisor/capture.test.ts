import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { captureHostState } from './capture.ts'
import { killSession, startSupervisorDaemon } from './index.ts'
import { attachedPath, inputProtocolPath } from './paths.ts'
import { deliverToHost, sendControlToHost } from './deliver.ts'

for (const glyph of ['›', '»']) test(glyph + ' Codex capture ignores unrelated repaint, preserves styled occupancy and never attaches', async () => {
  const runDir = mkdtempSync('/tmp/viewport-'), session = 'codex-viewport'
  const script = String.raw`
    process.stdin.setRawMode(true)
    const show = text => process.stdout.write('\x1b[H\x1b[2K${glyph} ' + text)
    show('\x1b[2mghost\x1b[0m')
    const timer = setInterval(() => process.stdout.write('\x1b[3;1H' + Date.now()), 20)
    process.stdin.on('data', () => { clearInterval(timer); show('human draft') })
    require('node:fs').writeFileSync('ready', '')
  `
  try {
    const host = await startSupervisorDaemon({ session, runDir, runtime: 'codex',
      serve: { cwd: runDir, env: { HOME: runDir }, argv: [process.execPath, '-e', script] } })
    expect(host.state).toBe('started')
    for (let i = 0; i < 100 && !existsSync(join(runDir, 'ready')); i++) await Bun.sleep(20)
    expect(existsSync(join(runDir, 'ready'))).toBe(true)
    const start = Date.now()
    const observation = captureHostState(runDir, session)
    await Bun.sleep(40)
    expect(existsSync(attachedPath(runDir, session))).toBe(false)
    const empty = await observation
    expect(empty?.text).toContain('ghost')
    expect(empty?.composerOccupied).toBe(false)
    expect(Date.now() - start).toBeLessThan(1200) // no 1500ms stream timeout
    expect((await sendControlToHost(runDir, session, [Buffer.from('x')])).ok).toBe(true)
    const occupied = await captureHostState(runDir, session)
    expect(occupied?.text).toContain('human draft')
    expect(occupied?.composerOccupied).toBe(true)
    expect(empty?.inputSeq).toBe(0)
    expect(occupied?.inputSeq).toBe(1)
    const stale = await deliverToHost(runDir, session, 'stale', { inputSeq: empty!.inputSeq })
    expect(stale.inputStarted).toBe(false)
    expect((await sendControlToHost(runDir, session, [Buffer.from('\r')], { inputSeq: empty!.inputSeq })).ok).toBe(false)
    // A current revision is not itself permission to overwrite a draft.
    const draft = await deliverToHost(runDir, session, 'draft', { inputSeq: occupied!.inputSeq })
    expect(draft.inputStarted).toBe(false)
    expect((await captureHostState(runDir, session))?.inputSeq).toBe(1)
    // An older host advertises only its pid. Same terminal, legacy reader.
    writeFileSync(inputProtocolPath(runDir, session), String(host.pid))
    expect(await captureHostState(runDir, session)).toEqual({ text: occupied!.text, composerOccupied: true })
  } finally {
    killSession(runDir, session)
    await Bun.sleep(300)
    rmSync(runDir, { recursive: true, force: true })
  }
})
