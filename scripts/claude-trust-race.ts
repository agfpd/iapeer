import { ensureClaudeTrust } from '../src/launch/claudeTrust.ts'
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'
assert.equal(process.env.IAPEER_TEST_SANDBOX, '1')
if (process.argv[2]) {
  const [root, id, start] = process.argv.slice(2)
  assert.match(realpathSync(root), /^\/(private\/)?tmp\/cc-(race|proof)-[a-zA-Z0-9]+$/)
  assert.match(id, /^\w+$/)
  Bun.sleepSync(Math.max(0, Number(start) - Date.now()))
  const result = ensureClaudeTrust([root + '/' + id, '/'], root, { CLAUDE_CONFIG_DIR: root })
  assert.equal(result.state, 'written', result.detail)
} else {
  const root = realpathSync(mkdtempSync('/tmp/cc-race-'))
  try {
    const file = root + '/.claude.json'
    writeFileSync(file, JSON.stringify({ padding: 'x'.repeat(240000) }))
    const start = String(Date.now() + 600)
    const children = Array.from({ length: 8 }, (_, i) =>
      Bun.spawn([process.execPath, import.meta.path, root, String(i), start]),
    )
    const exits = await Promise.all(children.map((p) => p.exited))
    const keys = Object.keys(JSON.parse(readFileSync(file, 'utf8')).projects)
    console.log({ exits, keys })
    assert.ok(exits.every(code => code === 0))
    assert.equal(keys.length, 9)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
