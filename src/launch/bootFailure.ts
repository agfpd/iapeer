import { closeSync, fstatSync, openSync, readSync, type Stats } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'

export type CodexBootFailure = 'codex-workspace-routing-timeout' | 'codex-workspace-routing-failed'

// Only diagnose the native fatal line at the end of the current attempt's PTY output.
// In particular, never quote arbitrary runtime output in an IAP error or lifecycle event.
export function codexBootFailure(path: string, before?: Stats): CodexBootFailure | undefined {
  try {
    const fd = openSync(path, 'r')
    try {
      const after = fstatSync(fd)
      // On replacement/truncation we cannot attribute bytes to this attempt. Fail unclassified.
      if (!after.isFile() || (before && (before.dev !== after.dev || before.ino !== after.ino))) return
      const start = Math.max(before?.size ?? 0, after.size - 8192)
      if (start >= after.size) return
      const buf = Buffer.alloc(after.size - start)
      const size = readSync(fd, buf, 0, buf.length, start)
      if (size !== buf.length) return
      const tail = stripVTControlCharacters(buf.toString('utf8')).trimEnd()
      const fatal = /(?:^|\n)Error: account\/read failed(?: during TUI bootstrap)?: account\/read failed: workspace routing discovery (timed out|failed) \(code -32603\)$/.exec(tail)
      if (fatal) return fatal[1] === 'timed out' ? 'codex-workspace-routing-timeout' : 'codex-workspace-routing-failed'
    } finally { closeSync(fd) }
  } catch { /* diagnostic only: unreadable or rotated pane logs must not mask failure */ }
}
