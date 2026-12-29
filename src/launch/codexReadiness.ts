// The composer can change glyph mid-session. Menu selectors are NOT
// interchangeable: this helper is only for the input row.
export const codexPromptGlyphs = ['›', '»']
export function lastCodexPrompt(text: string) {
  return [...text.matchAll(/^[ \t]*([›»])(?: ([^\n]*))?$/gm)].at(-1)
}

// Codex 0.180 overlays the composer rather than replacing it. In particular
// the underlying prompt can still be visible to the LEFT of "Goal:" while
// the picker is being drawn. Block partial frames, but never treat a quote
// above a later composer as a live menu. Only the complete, aligned picker
// at the bottom is actionable; the goal and replay above it are arbitrary.
export function codexPausedGoal(pane: string) {
  const title = 'Resume paused goal?'
  if (!pane.includes(title)) return null
  const lines = pane.trimEnd().split('\n')
  const header = lines.findLastIndex((s, i) => {
    const x = s.indexOf(title)
    return x >= 2 && /^[ ─]*Resume paused goal\?[ ─]*$/.test(s) &&
      lines[i + 1]?.startsWith('Goal:', x)
  })
  if (header < 0) return null
  const col = lines[header].indexOf(title)
  const row = lines.length - (lines.at(-2) === '' ? 4 : 3)
  const pad = ' '.repeat(col)
  if (row >= header + 2 && lines.at(-1) === pad + 'enter select · esc back' &&
      lines[row] === pad.slice(2) + '› 1. Resume goal   Mark it active and continue when idle' &&
      lines[row + 1] === pad + '2. Leave paused  Keep it paused; use /goal resume later')
    return { row, col: col - 2 }
  return lines.slice(header + 2).some(s => /^ *[›»](?! +\d+\. )/.test(s)) ? 'quoted' : 'incomplete'
}

// Startup paints a placeholder input arrow before account/read/session initialization completes.
// These are native startup rows, not arbitrary occurrences of "loading" in conversation text.
export function codexBootstrapPending(pane: string): boolean {
  return /^\s*(?:(?:Resuming|Forking) session[….]*|loading|Waiting for startup\s*·.*)\s*$/mi.test(pane)
    || /^\s*>_ OpenAI Codex[^\n]*\bloading\b/m.test(pane)
    || /^\s*Error: [^\n]*failed during TUI bootstrap:/m.test(pane)
}
export function codexInputReady(pane: string): boolean {
  return codexInputObstacle(pane) === null
}
export function codexInputObstacle(pane: string) {
  const goal = codexPausedGoal(pane)
  if (goal && goal !== 'quoted') return 'selection'
  if (pane.includes('Press enter to continue')) return 'continue-modal'
  if (codexBootstrapPending(pane)) return 'bootstrap'
  const composer = lastCodexPrompt(pane)
  if (!composer || composer[2] === undefined) return 'no-composer'
  if (/^\s*\d+\. /.test(composer[2])) return 'selection'
  const footer = pane.slice(composer.index! + composer[0].length)
  // Unlike ›, » is also common in prose. Never accept a standalone quote.
  if (composer[1] === '»' && !/(?:← for agents|\? for shortcuts)/.test(footer)) return 'no-footer'
  // v0.164's NEW-thread startup replaces the loading row with cwd and shows no
  // loading text at all. Its header + placeholder has NO initialized footer.
  // Do not demand a splash on resume (it can scroll away), nor a specific model/statusline.
  if (pane.includes('>_ OpenAI Codex') && !footer.trim()) return 'no-footer'
  return null
}
