// The composer can change glyph mid-session. Menu selectors are NOT
// interchangeable: this helper is only for the input row.
export const codexPromptGlyphs = ['›', '»']
export function lastCodexPrompt(text: string) {
  return [...text.matchAll(/^[ \t]*([›»])(?: ([^\n]*))?$/gm)].at(-1)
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
