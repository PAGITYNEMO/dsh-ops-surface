/**
 * Behaviour and contract suites for the reshaped surface.
 *
 * Every assertion here fails if the corresponding design decision is reverted:
 * the wire budget, the accepted argument-name spellings, the absence of a prompt
 * section, and each just-in-time constraint.
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync, readdirSync, symlinkSync } from 'node:fs'
import { boot, call, names, sections, shutdown } from './harness.mjs'
import { measureWire, tokens } from './budget.mjs'
import { TOOL_WIRE_BUDGET_TOKENS } from '../lib/contract.js'

const results = { pass: 0, fail: 0, failures: [] }
async function test(name, body) {
  try { await body(); results.pass += 1; process.stdout.write(`  ok   ${name}\n`) } catch (error) {
    results.fail += 1
    results.failures.push({ name, error })
    process.stdout.write(`  FAIL ${name}: ${error.message}\n`)
  }
}
const workspace = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'surface-ws-'))
  return root
}

/* ---------------------------------------------------------------- wire cost */

await test('wire budget: five schemas stay under the gate and under the host surface', () => {
  const { total, perTool } = measureWire()
  assert.ok(total <= TOOL_WIRE_BUDGET_TOKENS, `wire ${total} > budget ${TOOL_WIRE_BUDGET_TOKENS} (${JSON.stringify(perTool)})`)
  // The host's own read/write/edit/glob/grep measure 615 cl100k tokens.
  assert.ok(total < 615, `wire ${total} is not below the host's own 615-token file surface`)
})

await test('argument grammar matches the host tools so priors transfer', async () => {
  const { PARAMETERS } = await import('../lib/contract.js')
  const official = {
    read: ['file_path', 'offset', 'limit'],
    write: ['file_path', 'content'],
    edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
    glob: ['pattern', 'path'],
    grep: ['pattern', 'path', 'include'],
  }
  for (const key of ['read', 'write', 'edit', 'glob', 'grep']) {
    const ours = new Set(Object.keys(PARAMETERS[key].properties))
    if (key === 'read') { assert.ok(ours.has('files'), 'read batches with files[]'); continue }
    for (const name of official[key]) assert.ok(ours.has(name), `${key} must accept the host argument "${name}"`)
  }
  // The divergence that cost the most in 0.5.x: a model-supplied 64-hex revision.
  const all = JSON.stringify(PARAMETERS)
  assert.equal(all.includes('expectedRevision'), false, 'no mutation takes a revision argument; the plugin derives it')
  assert.equal(all.includes('oldText'), false, 'the host spells it old_string')
})

/* -------------------------------------------------------------- no prompt tax */

await test('the plugin adds no system-prompt section', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    const list = await sections(ctx, agent)
    const mine = list.filter((entry) => String(entry.name).startsWith('dsh-ops'))
    assert.deepEqual(mine.map((entry) => entry.name), [], 'the surface must cost zero prompt tokens')
    // And nothing it renders may be smuggled in through another section.
    const text = list.map((entry) => String(entry.text ?? '')).join('\n')
    assert.equal(text.includes('ops_read'), false, 'no section may advertise the tools; the wire does that')
  } finally { await shutdown(ctx) }
})

/* --------------------------------------------------------------------- read */

await test('read returns a header and N: lines, with no invariants', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }] }, agent)
    assert.equal(text, 'a.ts (lines 1-3 of 3)\n1: one\n2: two\n3: three')
    for (const noise of ['complete=', 'TruncatedBy', '[Notice', 'revision=']) {
      assert.equal(text.includes(noise), false, `successful output must not carry "${noise}"`)
    }
  } finally { await shutdown(ctx) }
})

await test('read honours offset/limit and marks the cut', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\nfour\nfive\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', offset: 2, limit: 2 }] }, agent)
    assert.equal(text, 'a.ts (lines 2-3 of 5)\n2: two\n3: three\n[+2 lines; offset=4]')
  } finally { await shutdown(ctx) }
})

await test('numeric strings are read, clamps are announced, and unknown keys are not silent', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\nfour\nfive\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const numeric = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', offset: '2', limit: '2' }] }, agent)
    assert.equal(numeric.text, 'a.ts (lines 2-3 of 5)\n2: two\n3: three\n[+2 lines; offset=4]')
    const clamped = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', offset: -3, limit: 0 }] }, agent)
    assert.ok(clamped.text.includes('a.ts: offset -3 clamped to 1'), clamped.text)
    assert.ok(clamped.text.includes('a.ts: limit 0 clamped to 1'), clamped.text)
    const scalar = await call(ctx, 'ops_read', { files: 'a.ts', offset: 4, limit: 1 }, agent)
    assert.equal(scalar.text, 'a.ts (lines 4-4 of 5)\n4: four\n[+1 lines; offset=5]')
    const typo = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }], limt: 2 }, agent)
    assert.ok(typo.text.includes('ignored unknown argument: "limt"'), `unknown keys must be announced: ${typo.text}`)
  } finally { await shutdown(ctx) }
})

await test('an invalid batch entry is named, not silently dropped', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'a\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', {
      files: [{ file_path: 'a.ts' }, { wrong: 1 }, { file_path: 'missing.ts' }],
    }, agent)
    assert.ok(text.includes('a.ts (lines 1-1 of 1)'), text)
    assert.ok(text.includes('(missing file_path): INVALID_ARGUMENT'), text)
    assert.ok(text.includes('missing.ts (lines') === false && text.includes('missing.ts: NOT_FOUND'), text)
  } finally { await shutdown(ctx) }
})

await test('one call reads several files', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'a\n', 'utf8')
  writeFileSync(path.join(root, 'b.ts'), 'b\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }, { file_path: 'b.ts' }] }, agent)
    assert.ok(text.includes('a.ts (lines 1-1 of 1)'), text)
    assert.ok(text.includes('b.ts (lines 1-1 of 1)'), text)
  } finally { await shutdown(ctx) }
})

await test('a missing file is a returned value, not a throw', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    const { text, value } = await call(ctx, 'ops_read', { files: [{ file_path: 'nope.ts' }] }, agent)
    assert.equal(value.status, 'ok')
    assert.ok(text.includes('NOT_FOUND'), text)
    assert.ok(text.includes('nope.ts'), text)
  } finally { await shutdown(ctx) }
})

await test('an unchanged re-read collapses to a pointer, and fresh forces the body', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n') + '\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const first = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }] }, agent)
    assert.ok(first.text.includes('1: line 1'))
    const second = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }] }, agent)
    assert.ok(/unchanged since call/.test(second.text), second.text)
    assert.ok(second.text.length < first.text.length, 'the pointer must be shorter than the body')
    const fresh = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', fresh: true }] }, agent)
    assert.ok(fresh.text.includes('1: line 1'), 'fresh must return the body')
  } finally { await shutdown(ctx) }
})

await test('binary content is refused with a code', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0, 1, 2, 3]))
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'blob.bin' }] }, agent)
    assert.ok(text.includes('BINARY'), text)
  } finally { await shutdown(ctx) }
})

await test('a binary target can still be overwritten, because a write is bytes', async () => {
  const root = workspace()
  const file = path.join(root, 'blob.bin')
  writeFileSync(file, Buffer.from([0, 1, 2, 3]))
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_write', { file_path: 'blob.bin', content: 'now text\n' }, agent)
    assert.equal(text, 'blob.bin written (1 line)')
    assert.equal(readFileSync(file, 'utf8'), 'now text\n')
  } finally { await shutdown(ctx) }
})

await test('a single line larger than the read budget is refused, not returned', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'huge.txt'), 'x'.repeat(100000) + '\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'huge.txt' }] }, agent)
    assert.ok(text.includes('LINE_TOO_LONG'), text)
    assert.ok(text.length < 1000, `the error must stay small, got ${text.length} characters`)
  } finally { await shutdown(ctx) }
})

/* -------------------------------------------------------------------- write */

await test('write reports created versus replaced, in lines', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    const created = await call(ctx, 'ops_write', { file_path: 'dir/new.ts', content: 'a\nb\n' }, agent)
    assert.equal(created.text, 'dir/new.ts created (2 lines)')
    assert.ok(readFileSync(path.join(root, 'dir/new.ts'), 'utf8') === 'a\nb\n', 'parents are created and bytes are exact')
    const replaced = await call(ctx, 'ops_write', { file_path: 'dir/new.ts', content: 'a\nb\nc\n' }, agent)
    assert.equal(replaced.text, 'dir/new.ts written (2 → 3 lines)')
  } finally { await shutdown(ctx) }
})

await test('a write after an unseen external change is refused as STALE', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'one\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }] }, agent)
    writeFileSync(file, 'changed by someone else\n', 'utf8')
    const { text } = await call(ctx, 'ops_write', { file_path: 'a.ts', content: 'mine\n' }, agent)
    assert.ok(text.includes('STALE'), text)
    assert.equal(readFileSync(file, 'utf8'), 'changed by someone else\n', 'a refused write must not touch the file')
  } finally { await shutdown(ctx) }
})

await test('STALE detection follows the same file through a junction', async () => {
  const root = workspace()
  const real = path.join(root, 'real')
  mkdirSync(real, { recursive: true })
  const file = path.join(real, 'h.txt')
  writeFileSync(file, 'one\n', 'utf8')
  let linked = false
  try {
    symlinkSync(real, path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch { /* symlinks unavailable */ }
  if (!linked) return
  const { ctx, agent } = await boot({ root })
  try {
    await call(ctx, 'ops_read', { files: [{ file_path: 'real/h.txt' }] }, agent)
    writeFileSync(file, 'changed elsewhere\n', 'utf8')
    const stale = await call(ctx, 'ops_write', { file_path: 'alias/h.txt', content: 'mine\n' }, agent)
    assert.ok(stale.text.includes('STALE'), stale.text)
    assert.equal(readFileSync(file, 'utf8'), 'changed elsewhere\n')
  } finally { await shutdown(ctx) }
})

await test('workspace-write fences writes to the session root', async () => {
  const root = workspace()
  const outside = path.join(os.tmpdir(), `surface-outside-${Date.now()}.txt`)
  const { ctx, agent } = await boot({ root, mode: 'workspace-write' })
  try {
    const denied = await call(ctx, 'ops_write', { file_path: outside, content: 'escaped\n' }, agent)
    assert.ok(denied.text.includes('DENIED'), denied.text)
    assert.equal(existsSync(outside), false, 'a denied write must not create the file')
    const parentEscape = await call(ctx, 'ops_write', { file_path: '../surface-escape.txt', content: 'x' }, agent)
    assert.ok(parentEscape.text.includes('DENIED'), parentEscape.text)
    const inside = await call(ctx, 'ops_write', { file_path: 'inside/ok.txt', content: 'ok\n' }, agent)
    assert.ok(inside.text.includes('created'), inside.text)
    assert.equal(readFileSync(path.join(root, 'inside/ok.txt'), 'utf8'), 'ok\n')
    writeFileSync(outside, 'outside\n', 'utf8')
    const edit = await call(ctx, 'ops_edit', { file_path: outside, old_string: 'outside', new_string: 'changed' }, agent)
    assert.ok(edit.text.includes('DENIED'), edit.text)
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n')
  } finally {
    rmSync(outside, { force: true })
    await shutdown(ctx)
  }
})

await test('read-only authority refuses mutations by returned value', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root, mode: 'read-only' })
  try {
    const { text } = await call(ctx, 'ops_write', { file_path: 'a.ts', content: 'x' }, agent)
    assert.ok(text.includes('READ_ONLY'), text)
    assert.equal(names(ctx, agent).includes('ops_write'), true, 'the tool stays listed; authority is enforced per call')
  } finally { await shutdown(ctx) }
})

/* --------------------------------------------------------------------- edit */

await test('edit applies a unique replacement and counts lines', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'const a = 1\nconst b = 2\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }] }, agent)
    const { text } = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'const b = 2', new_string: 'const b = 3' }, agent)
    assert.equal(text, 'a.ts edited (2 → 2 lines, 1 replacement)')
    assert.equal(readFileSync(path.join(root, 'a.ts'), 'utf8'), 'const a = 1\nconst b = 3\n')
  } finally { await shutdown(ctx) }
})

await test('ambiguous and absent matches name the fix', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'x\nx\ny\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const ambiguous = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'x', new_string: 'z' }, agent)
    assert.ok(ambiguous.text.includes('AMBIGUOUS'), ambiguous.text)
    assert.ok(ambiguous.text.includes('replace_all'), 'the error carries the fix')
    const missing = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'nope', new_string: 'z' }, agent)
    assert.ok(missing.text.includes('NO_MATCH'), missing.text)
    const all = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'x', new_string: 'z', replace_all: true }, agent)
    assert.ok(all.text.includes('2 replacements'), all.text)
    assert.equal(readFileSync(path.join(root, 'a.ts'), 'utf8'), 'z\nz\ny\n')
  } finally { await shutdown(ctx) }
})

await test('edit preserves CRLF bytes outside the replaced text', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'one\r\ntwo\r\nthree\r\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'two', new_string: 'TWO' }, agent)
    assert.ok(text.includes('edited'), text)
    assert.equal(readFileSync(file, 'utf8'), 'one\r\nTWO\r\nthree\r\n')
    const read = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts' }] }, agent)
    assert.equal(read.text.includes('\r'), false, 'the display strips the CR, not the file')
  } finally { await shutdown(ctx) }
})

await test('LF-shaped edits match a CRLF file, keep CRLF, and say so', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'one\r\ntwo\r\nthree\r\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const multi = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'one\ntwo', new_string: 'ONE\nTWO' }, agent)
    assert.ok(multi.text.includes('old_string matched after conversion to CRLF'), multi.text)
    assert.ok(multi.text.includes('new_string written as CRLF'), multi.text)
    assert.equal(readFileSync(file, 'utf8'), 'ONE\r\nTWO\r\nthree\r\n')
    const inserted = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'three', new_string: 'THREE\nFOUR' }, agent)
    assert.ok(inserted.text.includes('new_string written as CRLF'), inserted.text)
    assert.equal(readFileSync(file, 'utf8'), 'ONE\r\nTWO\r\nTHREE\r\nFOUR\r\n', 'inserted lines follow the file style')
  } finally { await shutdown(ctx) }
})

await test('an exact old_string wins over a line-ending adaptation in a mixed file', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'x\nfoo\r\nfoo\ny\r\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'foo\n', new_string: 'BAR' }, agent)
    assert.ok(text.includes('edited'), text)
    assert.equal(text.includes('line endings:'), false, `an exact match must not be reported as adapted: ${text}`)
    assert.equal(readFileSync(file, 'utf8'), 'x\nfoo\r\nBARy\r\n', 'only the exact LF occurrence is replaced')
  } finally { await shutdown(ctx) }
})

await test('edit treats new_string literally, including dollar sequences', async () => {
  const root = workspace()
  const file = path.join(root, 'run.sh')
  writeFileSync(file, 'echo START\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    // `$&`, `$$`, `$\`` and `$'` are all replacement patterns to String.replace.
    const literal = 'price=$& total=$$ cmd=$` apostrophe=$\''
    const { text } = await call(ctx, 'ops_edit', { file_path: 'run.sh', old_string: 'START', new_string: literal }, agent)
    assert.ok(text.includes('edited'), text)
    assert.equal(readFileSync(file, 'utf8'), `echo ${literal}\n`, 'the replacement must not be interpreted')
  } finally { await shutdown(ctx) }
})

await test('a first edit needs no prior read: the cost of preventing is a whole request', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'const a = 1\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: '1', new_string: '2' }, agent)
    assert.ok(text.includes('edited'), `an unseen file must be editable without a round trip: ${text}`)
    assert.equal(readFileSync(file, 'utf8'), 'const a = 2\n')
  } finally { await shutdown(ctx) }
})

await test('missing new_string is refused instead of deleting the matched text', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'alpha\nbeta\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const missing = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'beta' }, agent)
    assert.ok(missing.text.includes('INVALID_ARGUMENT'), missing.text)
    assert.ok(missing.text.includes('new_string'), missing.text)
    assert.equal(readFileSync(file, 'utf8'), 'alpha\nbeta\n', 'a missing replacement must not delete text')
    const explicitDelete = await call(ctx, 'ops_edit', { file_path: 'a.ts', old_string: 'beta', new_string: '' }, agent)
    assert.ok(explicitDelete.text.includes('edited'), explicitDelete.text)
    assert.equal(readFileSync(file, 'utf8'), 'alpha\n\n', 'an explicit empty new_string still deletes')
  } finally { await shutdown(ctx) }
})

await test('an edit invalidates old line ranges instead of claiming the file was re-read', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'ledger.txt'), Array.from({ length: 10 }, (_, index) => `L${index + 1}`).join('\n') + '\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    await call(ctx, 'ops_read', { files: [{ file_path: 'ledger.txt', offset: 1, limit: 2 }] }, agent)
    await call(ctx, 'ops_edit', { file_path: 'ledger.txt', old_string: 'L2', new_string: 'X2' }, agent)
    const unread = await call(ctx, 'ops_read', { files: [{ file_path: 'ledger.txt', offset: 5, limit: 2 }] }, agent)
    assert.ok(unread.text.includes('5: L5') && unread.text.includes('6: L6'), unread.text)
    assert.equal(unread.text.includes('unchanged'), false, 'lines never shown must be returned after an edit')
    const editedRange = await call(ctx, 'ops_read', { files: [{ file_path: 'ledger.txt', offset: 1, limit: 2 }] }, agent)
    assert.ok(editedRange.text.includes('2: X2'), editedRange.text)
  } finally { await shutdown(ctx) }
})

await test('a directory read names the directory and the next move', async () => {
  const root = workspace()
  mkdirSync(path.join(root, 'folder'), { recursive: true })
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'folder' }] }, agent)
    assert.ok(text.includes('IS_DIRECTORY'), text)
    assert.ok(text.includes('ops_glob'), 'the fix points at the tool that can help')
  } finally { await shutdown(ctx) }
})

await test('grep accepts a single file path as well as a directory', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'keep\ndrop\nkeep\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_grep', { pattern: 'keep', path: 'a.ts' }, agent)
    assert.equal(text, 'a.ts\n1: keep\n3: keep')
  } finally { await shutdown(ctx) }
})

await test('a host without a sandbox policy still serves mutations', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'x\n', 'utf8')
  const { ctx, agent } = await boot({ root, withSandbox: false })
  try {
    const { text } = await call(ctx, 'ops_write', { file_path: 'a.ts', content: 'y\n' }, agent)
    assert.ok(text.includes('written'), text)
    assert.equal(readFileSync(file, 'utf8'), 'y\n')
  } finally { await shutdown(ctx) }
})

/* --------------------------------------------------------------------- glob */

await test('glob matches basenames at depth and skips node_modules', async () => {
  const root = workspace()
  mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
  mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true })
  writeFileSync(path.join(root, 'src', 'deep', 'a.ts'), 'x', 'utf8')
  writeFileSync(path.join(root, 'node_modules', 'x', 'b.ts'), 'x', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_glob', { pattern: '*.ts' }, agent)
    assert.ok(text.includes('src/deep/a.ts'), text)
    assert.equal(text.includes('node_modules'), false, 'node_modules is never walked')
  } finally { await shutdown(ctx) }
})

/* --------------------------------------------------------------------- grep */

await test('grep groups by file so the path is paid once', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'dispatch(1)\ndispatch(2)\ndispatch(3)\n', 'utf8')
  writeFileSync(path.join(root, 'b.ts'), 'dispatch(4)\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_grep', { pattern: 'dispatch' }, agent)
    assert.equal(text.split('a.ts').length - 1, 1, `the path must appear once per file:\n${text}`)
    assert.ok(text.includes('1: dispatch(1)'), text)
    assert.ok(text.includes('\nb.ts'), 'a blank line separates files')
  } finally { await shutdown(ctx) }
})

await test('grep count and files modes answer aggregate questions', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'k\nk\n', 'utf8')
  writeFileSync(path.join(root, 'b.ts'), 'k\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const count = await call(ctx, 'ops_grep', { pattern: '^k$', output_mode: 'count' }, agent)
    assert.ok(count.text.includes('a.ts: 2'), count.text)
    assert.ok(count.text.includes('total: 3'), count.text)
    const files = await call(ctx, 'ops_grep', { pattern: '^k$', output_mode: 'files' }, agent)
    assert.equal(files.text.includes('total:'), false, files.text)
    const none = await call(ctx, 'ops_grep', { pattern: 'zzz' }, agent)
    assert.equal(none.text, 'no matches')
  } finally { await shutdown(ctx) }
})

await test('an invalid pattern is a one-line error naming the dialect', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_grep', { pattern: '([' }, agent)
    assert.ok(text.includes('INVALID_PATTERN'), text)
    assert.ok(text.includes('JavaScript'), 'the fix names the dialect so the model stops using ripgrep syntax')
  } finally { await shutdown(ctx) }
})

/* ------------------------------------------------------- prior-shaped calls */

await test('a call shaped by the model prior is served, not rejected', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    // The host's own read shape (singular file_path at the root).
    const official = await call(ctx, 'ops_read', { file_path: 'a.ts' }, agent)
    assert.equal(official.text, 'a.ts (lines 1-2 of 2)\n1: one\n2: two')
    // 0.5.x's shape: `path` and a scalar instead of an array.
    const previous = await call(ctx, 'ops_read', { path: 'a.ts', limit: 1 }, agent)
    assert.ok(previous.text.startsWith('a.ts (lines 1-1 of 2)'), previous.text)
    // 0.5.x's edit shape.
    const edited = await call(ctx, 'ops_edit', { path: 'a.ts', oldText: 'one', newText: 'ONE' }, agent)
    assert.ok(edited.text.includes('edited'), edited.text)
    assert.equal(readFileSync(path.join(root, 'a.ts'), 'utf8'), 'ONE\ntwo\n')
    // An array of globs, and a glob filter under the name a glob tool would use.
    const globbed = await call(ctx, 'ops_glob', { pattern: ['*.ts', '*.md'] }, agent)
    assert.ok(globbed.text.includes('a.ts'), globbed.text)
    const filtered = await call(ctx, 'ops_grep', { pattern: 'ONE', glob: '*.ts' }, agent)
    assert.ok(filtered.text.includes('1: ONE'), filtered.text)
    // Several patterns, and case folding under grep's own flag.
    const alternation = await call(ctx, 'ops_grep', { pattern: ['ONE', 'two'] }, agent)
    assert.ok(alternation.text.includes('2: two'), alternation.text)
    const folded = await call(ctx, 'ops_grep', { pattern: 'one', ignore_case: true }, agent)
    assert.ok(folded.text.includes('1: ONE'), folded.text)
  } finally { await shutdown(ctx) }
})

await test('a repair of spelling is silent; a repair of meaning speaks', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'a\nb\nc\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const repaired = await call(ctx, 'ops_read', { path: 'a.ts' }, agent)
    assert.equal(repaired.text.includes('[read'), false, `a spelling fix must not add a note: ${repaired.text}`)
    const dropped = await call(ctx, 'ops_read', { files: Array.from({ length: 20 }, (_, index) => ({ file_path: 'a.ts', fresh: true, offset: 1, limit: 1 })) }, agent)
    assert.ok(/\[\d+ of 20 files|read 16 of 20/.test(dropped.text), `dropping files must be announced: ${dropped.text}`)
  } finally { await shutdown(ctx) }
})

await test('a call with no usable path is an error, never an empty success', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    for (const args of [{}, { files: [] }, { files: [{}] }]) {
      const { text } = await call(ctx, 'ops_read', args, agent)
      assert.ok(text.includes('INVALID_ARGUMENT'), `empty arguments must not render as "": ${JSON.stringify(args)} -> ${JSON.stringify(text)}`)
      assert.ok(text.includes('file_path'), 'the error names the shape that is missing')
    }
    const typo = await call(ctx, 'ops_read', { fiel_path: 'a.ts' }, agent)
    assert.ok(typo.text.includes('INVALID_ARGUMENT') || typo.text.includes('as file_path'), typo.text)
  } finally { await shutdown(ctx) }
})

await test('a write with no content is refused instead of truncating the file', async () => {
  const root = workspace()
  const file = path.join(root, 'a.ts')
  writeFileSync(file, 'keep me\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const missing = await call(ctx, 'ops_write', { file_path: 'a.ts' }, agent)
    assert.ok(missing.text.includes('content is required'), missing.text)
    assert.equal(readFileSync(file, 'utf8'), 'keep me\n', 'a refused write must not touch the file')
    const typo = await call(ctx, 'ops_write', { file_path: 'a.ts', contnet: 'oops' }, agent)
    assert.ok(typo.text.includes('contnet'), `the error must name the key it ignored: ${typo.text}`)
    assert.equal(readFileSync(file, 'utf8'), 'keep me\n')
    const empty = await call(ctx, 'ops_write', { file_path: 'empty.ts', content: '' }, agent)
    assert.ok(empty.text.includes('created'), 'an empty content is a legitimate value')
  } finally { await shutdown(ctx) }
})

await test('the continuation footer names the argument that resumes the read', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), '1\n2\n3\n4\n5\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const first = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', limit: 2 }] }, agent)
    assert.ok(first.text.endsWith('[+3 lines; offset=3]'), first.text)
    const next = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', offset: 3, limit: 2 }] }, agent)
    assert.equal(next.text, 'a.ts (lines 3-4 of 5)\n3: 3\n4: 4\n[+1 lines; offset=5]')
  } finally { await shutdown(ctx) }
})

await test('an offset past the end is an error with the valid range', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), 'a\nb\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'a.ts', offset: 99 }] }, agent)
    assert.ok(text.includes('OUT_OF_RANGE'), text)
    assert.ok(text.includes('1-2'), 'the fix names the range that exists')
  } finally { await shutdown(ctx) }
})

await test('a UTF-16 file is read, not called binary', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'u16.txt'), Buffer.from('\ufeffhello\nworld\n', 'utf16le'))
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'u16.txt' }] }, agent)
    assert.equal(text, 'u16.txt (lines 1-2 of 2)\n1: hello\n2: world')
  } finally { await shutdown(ctx) }
})

await test('edit preserves UTF-8 BOM and UTF-16LE/BE instead of silently transcoding', async () => {
  const root = workspace()
  const bom = path.join(root, 'bom.txt')
  const le = path.join(root, 'le.txt')
  const be = path.join(root, 'be.txt')
  writeFileSync(bom, '\ufeffalpha\nbeta\n', 'utf8')
  writeFileSync(le, Buffer.from('\ufeffhello\nworld\n', 'utf16le'))
  const beBytes = Buffer.from('\ufeff甲\n乙\n', 'utf16le')
  beBytes.swap16()
  writeFileSync(be, beBytes)
  const { ctx, agent } = await boot({ root })
  try {
    const bomEdit = await call(ctx, 'ops_edit', { file_path: 'bom.txt', old_string: 'beta', new_string: 'BETA' }, agent)
    assert.ok(bomEdit.text.includes('kept UTF-8 BOM'), bomEdit.text)
    assert.equal(readFileSync(bom, 'utf8'), '\ufeffalpha\nBETA\n')
    const leEdit = await call(ctx, 'ops_edit', { file_path: 'le.txt', old_string: 'world', new_string: '地球' }, agent)
    assert.ok(leEdit.text.includes('kept UTF-16 LE'), leEdit.text)
    assert.equal(readFileSync(le, 'utf16le'), '\ufeffhello\n地球\n')
    const beEdit = await call(ctx, 'ops_edit', { file_path: 'be.txt', old_string: '乙', new_string: '二' }, agent)
    assert.ok(beEdit.text.includes('kept UTF-16 BE'), beEdit.text)
    const after = Buffer.from(readFileSync(be))
    after.swap16()
    assert.equal(after.toString('utf16le'), '\ufeff甲\n二\n')
  } finally { await shutdown(ctx) }
})

await test('invalid UTF-8 is refused, never round-tripped as replacement characters', async () => {
  const root = workspace()
  const file = path.join(root, 'gbk.txt')
  const original = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0x0a])
  writeFileSync(file, original)
  const { ctx, agent } = await boot({ root })
  try {
    const read = await call(ctx, 'ops_read', { files: [{ file_path: 'gbk.txt' }] }, agent)
    assert.ok(read.text.includes('ENCODING'), read.text)
    assert.ok(read.text.includes('not valid UTF-8'), read.text)
    assert.equal(read.text.includes('\ufffd'), false, 'mojibake must never be shown as if it were the file text')
    const edit = await call(ctx, 'ops_edit', { file_path: 'gbk.txt', old_string: 'x', new_string: 'y' }, agent)
    assert.ok(edit.text.includes('ENCODING'), edit.text)
    assert.deepEqual(readFileSync(file), original, 'a refused edit must leave the legacy bytes untouched')
  } finally { await shutdown(ctx) }
})

await test('grep still searches a non-UTF-8 file and announces the lenient decoding', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x54, 0x4f, 0x44, 0x4f, 0x20, 0x66, 0x69, 0x78, 0x0a]))
  writeFileSync(path.join(root, 'clean.txt'), 'nothing\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const hit = await call(ctx, 'ops_grep', { pattern: 'TODO' }, agent)
    assert.ok(hit.text.includes('TODO fix'), hit.text)
    assert.ok(hit.text.includes('non-UTF-8'), hit.text)
    const miss = await call(ctx, 'ops_grep', { pattern: 'ZZZ_NOT_THERE' }, agent)
    assert.ok(miss.text.includes('no matches'), miss.text)
    assert.ok(miss.text.includes('non-UTF-8'), `a no-match answer must say a legacy file was decoded leniently: ${miss.text}`)
    const read = await call(ctx, 'ops_read', { files: [{ file_path: 'latin.txt' }] }, agent)
    assert.ok(read.text.includes('ENCODING'), 'the read path stays strict about the same file')
  } finally { await shutdown(ctx) }
})

await test('a PDF is refused by name, with the converter as the fix', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'doc.pdf'), Buffer.from('%PDF-1.7\n1 0 obj\n'))
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'doc.pdf' }] }, agent)
    assert.ok(text.includes('BINARY'), text)
    assert.ok(text.includes('PDF'), 'the error names the format')
    assert.ok(text.includes('pdftotext'), 'the error names the converter')
  } finally { await shutdown(ctx) }
})

await test('a denied tool name is redirected on the real execution path', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root, withOfficial: true })
  try {
    const runtime = ctx.get('tools')
    const carrier = agent.ctx ?? ctx
    const call = (name, args, callId) => ({ name, arguments: args, agent, callId, signal: new AbortController().signal })
    if (typeof runtime.prepareScheduledExecution === 'function') {
      // The path the agent loop actually takes: prepare() runs `tools/pre-execute`
      // before the name is resolved, so a hidden name never reaches dispatch.
      const denied = await runtime.prepareScheduledExecution(call('read', { file_path: 'a.ts' }, 'c1'))
      assert.equal(denied.kind, 'post-result', `a hidden name must not dispatch (got ${denied.kind})`)
      assert.ok(denied.result.content[0].text.includes('ops_read'), denied.result.content[0].text)
      const served = await runtime.prepareScheduledExecution(call('ops_read', { files: [{ file_path: 'a.ts' }] }, 'c2'))
      assert.equal(served.kind, 'dispatch', 'the replacement still dispatches')
    }
    // The hook itself, independent of the scheduler's internal entry point.
    const direct = await ctx.waterfall(carrier, 'tools/pre-execute', { name: 'read', agent }, async () => ({ kind: 'allow' }))
    assert.equal(direct.kind, 'deny', 'the listener denies a hidden name')
    assert.ok(String(direct.reason).includes('ops_read'), direct.reason)
    const passed = await ctx.waterfall(carrier, 'tools/pre-execute', { name: 'bash', agent }, async () => ({ kind: 'allow' }))
    assert.equal(passed.kind, 'allow', 'other tools are untouched')
  } finally { await shutdown(ctx) }
})

await test('with hideOfficial:false there is nothing to redirect', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root, withOfficial: true, config: { hideOfficial: false } })
  try {
    const carrier = agent.ctx ?? ctx
    const decision = await ctx.waterfall(carrier, 'tools/pre-execute', { name: 'read', agent }, async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'allow', 'a visible official tool must not be denied by the redirect hook')
  } finally { await shutdown(ctx) }
})

/* ------------------------------------------------------------- not blocking */

await test('the default config denies the superseded host tools in the agent scope', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root, withOfficial: true })
  try {
    const visible = names(ctx, agent)
    for (const officialName of ['read', 'write', 'edit', 'glob', 'grep']) {
      assert.equal(visible.includes(officialName), false, `${officialName} must be denied when its replacement is present`)
    }
    for (const ours of ['ops_read', 'ops_write', 'ops_edit', 'ops_glob', 'ops_grep']) {
      assert.ok(visible.includes(ours), `${ours} must be visible`)
    }
  } finally { await shutdown(ctx) }
})

await test('hideOfficial:false keeps both surfaces, which is the graceful degradation', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root, withOfficial: true, config: { hideOfficial: false } })
  try {
    const visible = names(ctx, agent)
    assert.ok(visible.includes('read'), 'the host tool stays when denial is off')
    assert.ok(visible.includes('ops_read'), 'our tool stays either way')
  } finally { await shutdown(ctx) }
})

await test('the surface cannot fail prompt assembly', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    // Whatever the tools do, assembly stays a pure function of the prompt plugins.
    for (let index = 0; index < 3; index += 1) await sections(ctx, agent)
    await call(ctx, 'ops_read', { files: [{ file_path: 'missing.ts' }] }, agent)
    await sections(ctx, agent)
  } finally { await shutdown(ctx) }
})

/* ---------------------------------------------------------- security / io */

await test('credential stores are refused for read and glob, and skipped by grep', async () => {
  const root = workspace()
  mkdirSync(path.join(root, '.ssh'), { recursive: true })
  writeFileSync(path.join(root, '.ssh', 'id_rsa'), 'PRIVATE KEY MATERIAL\n', 'utf8')
  writeFileSync(path.join(root, '.ssh', 'secret.txt'), 'NEEDLE_IN_SSH\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const read = await call(ctx, 'ops_read', { files: [{ file_path: '.ssh/id_rsa' }] }, agent)
    assert.ok(read.text.includes('CREDENTIAL_DENIED'), read.text)
    assert.equal(read.text.includes('PRIVATE KEY MATERIAL'), false)
    const glob = await call(ctx, 'ops_glob', { pattern: '*', path: '.ssh' }, agent)
    assert.ok(glob.text.includes('CREDENTIAL_DENIED'), glob.text)
    const grep = await call(ctx, 'ops_grep', { pattern: 'NEEDLE_IN_SSH' }, agent)
    assert.equal(grep.text.includes('NEEDLE_IN_SSH'), false, 'grep must not walk a credential store')
  } finally { await shutdown(ctx) }
})

await test('a symlink that leaves the workspace is refused for read', async () => {
  const root = workspace()
  const outside = path.join(os.tmpdir(), `surface-link-${Date.now()}.txt`)
  writeFileSync(outside, 'OUTSIDE_SECRET\n', 'utf8')
  let linked = false
  try { symlinkSync(outside, path.join(root, 'link.txt'), 'file'); linked = true } catch { /* Windows without symlink privilege */ }
  if (!linked) { rmSync(outside, { force: true }); return }
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_read', { files: [{ file_path: 'link.txt' }] }, agent)
    assert.ok(text.includes('SYMLINK_ESCAPE'), text)
    assert.equal(text.includes('OUTSIDE_SECRET'), false)
  } finally {
    rmSync(outside, { force: true })
    await shutdown(ctx)
  }
})

await test('write is atomic, leaves no temp file, and caps oversized content', async () => {
  const root = workspace()
  const { ctx, agent } = await boot({ root })
  try {
    const written = await call(ctx, 'ops_write', { file_path: 'a.ts', content: 'one\n' }, agent)
    assert.ok(written.text.includes('created'), written.text)
    assert.equal(readFileSync(path.join(root, 'a.ts'), 'utf8'), 'one\n')
    assert.equal(readdirSync(root).some((name) => name.endsWith('.tmp')), false)
    const huge = 'x'.repeat(2 * 1024 * 1024 + 1)
    const rejected = await call(ctx, 'ops_write', { file_path: 'huge.txt', content: huge }, agent)
    assert.ok(rejected.text.includes('TOO_LARGE'), rejected.text)
    assert.equal(existsSync(path.join(root, 'huge.txt')), false)
  } finally { await shutdown(ctx) }
})

await test('grep preserves leading indentation', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.ts'), '  indented hit\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text } = await call(ctx, 'ops_grep', { pattern: 'indented' }, agent)
    assert.equal(text, 'a.ts\n1:   indented hit')
  } finally { await shutdown(ctx) }
})

await test('one read call stays inside the 100 KB response budget', async () => {
  const root = workspace()
  for (let index = 0; index < 4; index += 1) writeFileSync(path.join(root, `big${index}.txt`), String(index).repeat(30000) + '\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const { text, value } = await call(ctx, 'ops_read', { files: [0, 1, 2, 3].map(index => ({ file_path: `big${index}.txt` })) }, agent)
    assert.equal(value.files.length, 3, 'the fourth 30 KB body would take the response past 100 KB')
    assert.ok(value.notes?.some(note => note.includes('read 3 of 4 files')), JSON.stringify(value.notes))
    assert.equal(text.includes('3333'), false)
    assert.ok(value.files.every(file => file.lines[0].length === 30000), 'accepted lines are not silently clipped')
  } finally { await shutdown(ctx) }
})

await test('a truncated scan is never reported as no matches', async () => {
  const root = workspace()
  const big = path.join(root, 'big')
  mkdirSync(big, { recursive: true })
  for (let index = 0; index < 6001; index += 1) writeFileSync(path.join(big, `f${index}.dat`), 'x\n', 'utf8')
  const { ctx, agent } = await boot({ root })
  try {
    const noGlob = await call(ctx, 'ops_glob', { pattern: '*.nomatch' }, agent)
    assert.ok(noGlob.text.includes('scan stopped after 4000 files'), noGlob.text)
    assert.notEqual(noGlob.text, 'no files matched')
    const someGlob = await call(ctx, 'ops_glob', { pattern: '*.dat' }, agent)
    assert.ok(someGlob.text.includes('scan stopped after 4000 files'), someGlob.text)
    const noGrep = await call(ctx, 'ops_grep', { pattern: 'NEEDLE_NOT_THERE' }, agent)
    assert.ok(noGrep.text.includes('scan stopped after 6000 files'), noGrep.text)
    assert.notEqual(noGrep.text, 'no matches')
  } finally {
    await shutdown(ctx)
    rmSync(root, { recursive: true, force: true })
  }
})

await test('junctions cannot bypass the credential or workspace read fence', async () => {
  const root = workspace()
  mkdirSync(path.join(root, '.ssh'), { recursive: true })
  writeFileSync(path.join(root, '.ssh', 'config'), 'SECRET_SSH_CONFIG\n', 'utf8')
  writeFileSync(path.join(root, '.credentials.yaml'), 'token: SECRET_DSH_CREDENTIAL\n', 'utf8')
  const outside = path.join(os.tmpdir(), `surface-outside-${Date.now()}`)
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET\n', 'utf8')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  let linked = false
  try {
    symlinkSync(path.join(root, '.ssh'), path.join(root, 'innocent'), linkType)
    symlinkSync(outside, path.join(root, 'outside-link'), linkType)
    linked = true
  } catch { /* symlinks unavailable */ }
  if (!linked) { rmSync(outside, { recursive: true, force: true }); return }
  const { ctx, agent } = await boot({ root })
  try {
    const viaLink = await call(ctx, 'ops_read', { files: [{ file_path: 'innocent/config' }] }, agent)
    assert.ok(viaLink.text.includes('CREDENTIAL_DENIED'), viaLink.text)
    assert.equal(viaLink.text.includes('SECRET_SSH_CONFIG'), false)
    const viaWrite = await call(ctx, 'ops_write', { file_path: 'innocent/config', content: 'overwritten\n' }, agent)
    assert.ok(viaWrite.text.includes('CREDENTIAL_DENIED'), viaWrite.text)
    assert.equal(readFileSync(path.join(root, '.ssh', 'config'), 'utf8'), 'SECRET_SSH_CONFIG\n')
    const directRead = await call(ctx, 'ops_read', { files: [{ file_path: '.credentials.yaml' }] }, agent)
    assert.ok(directRead.text.includes('CREDENTIAL_DENIED'), directRead.text)
    const directWrite = await call(ctx, 'ops_write', { file_path: '.credentials.yaml', content: 'overwritten\n' }, agent)
    assert.ok(directWrite.text.includes('CREDENTIAL_DENIED'), directWrite.text)
    const escape = await call(ctx, 'ops_read', { files: [{ file_path: 'outside-link/secret.txt' }] }, agent)
    assert.ok(escape.text.includes('SYMLINK_ESCAPE'), escape.text)
    assert.equal(escape.text.includes('OUTSIDE_SECRET'), false)
  } finally {
    await shutdown(ctx)
    rmSync(outside, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------- reporting */

const { total } = measureWire()
process.stdout.write(`\nwire: ${total} tokens / budget ${TOOL_WIRE_BUDGET_TOKENS}\n`)
process.stdout.write(`pass ${results.pass}, fail ${results.fail}\n`)
if (results.fail > 0) {
  for (const failure of results.failures) process.stdout.write(`\n${failure.name}\n${failure.error.stack}\n`)
  process.exit(1)
}
