/**
 * Head-to-head measurement on one host, one file tree, one tokenizer.
 *
 * Compares, for identical content:
 *   official  - the host's own read/write/edit/glob/grep
 *   v1        - dsh-ops 0.5.0's renderer (fed the worker-shaped value it expects)
 *   v2        - this package
 */
import os from 'node:os'
import path from 'node:path'
import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { boot, call, shutdown } from './harness.mjs'
import { tokens } from './budget.mjs'

const V1 = process.env.DSH_OPS_V1_LIB
if (!V1) {
  console.error('Set DSH_OPS_V1_LIB to the lib directory of a dsh-ops 0.5.0 checkout to run this comparison.')
  process.exit(2)
}
const url = (p) => new URL('file:///' + p.replace(/\\/g, '/')).href
const { renderNative } = await import(url(`${V1}/file/native/render.js`))

// A fixed path, wiped first: absolute paths appear in v1's rendered output, so a
// random temp suffix would make byte-identical runs report different token counts.
const root = path.join(os.tmpdir(), 'dsh-ops-ab')
rmSync(root, { recursive: true, force: true })
mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
const lines = Array.from({ length: 143 }, (_, i) =>
  i % 5 === 0 ? `import { thing${i} } from './module${i}.js'` : `export function handler${i}(event) { return dispatch(event, ${i}) }`)
const mainFile = path.join(root, 'src', 'deep', 'sample.ts')
writeFileSync(mainFile, lines.join('\n') + '\n', 'utf8')
writeFileSync(path.join(root, 'src', 'second.ts'), 'export const a = dispatch(1)\nexport const b = dispatch(2)\n', 'utf8')
const bytes = Buffer.byteLength(lines.join('\n') + '\n')

const { ctx, agent } = await boot({ root, config: { hideOfficial: false }, withOfficial: true })
const available = ctx.get('tools').schemas(agent).map((schema) => schema.name).sort().join(',')
console.log('visible:', available)

const official = async (name, args) => {
  const definition = ctx.get('tools').get(name, agent)
  if (definition === undefined) throw new Error(`official tool "${name}" missing; visible: ${available}`)
  const value = await definition.execute(args, { callId: 'c', name, arguments: args, signal: new AbortController().signal, agent })
  return definition.output.render(args, value).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
}

const table = {}
const record = (scenario, row) => { table[scenario] = row }

/* ------------------------------------------------------------------ read 40 */
{
  const officialText = await official('read', { file_path: 'src/deep/sample.ts', offset: 1, limit: 40 })
  const v2 = await call(ctx, 'ops_read', { files: [{ file_path: 'src/deep/sample.ts', offset: 1, limit: 40 }] }, agent)
  const v1 = renderNative('inspect_local_file', { path: 'src/deep/sample.ts', offset: 1, limit: 40 }, {
    status: 'completed', complete: true, path: mainFile, revision: 'a'.repeat(64), bytes, lineCount: lines.length,
    items: lines.slice(0, 40).map((text, index) => ({ path: mainFile, line: index + 1, text })),
  })
  record('read 40 lines', { official: tokens(officialText), v1: tokens(v1), v2: tokens(v2.text) })
}

/* ----------------------------------------------------------------- read all */
{
  const officialText = await official('read', { file_path: 'src/deep/sample.ts' })
  const v2 = await call(ctx, 'ops_read', { files: [{ file_path: 'src/deep/sample.ts' }] }, agent)
  const v1 = renderNative('inspect_local_file', { path: 'src/deep/sample.ts' }, {
    status: 'completed', complete: true, path: mainFile, revision: 'a'.repeat(64), bytes, lineCount: lines.length,
    items: lines.map((text, index) => ({ path: mainFile, line: index + 1, text })),
  })
  record('read 143 lines', { official: tokens(officialText), v1: tokens(v1), v2: tokens(v2.text) })
}

/* --------------------------------------------------------------- read 8 files */
{
  for (let index = 0; index < 8; index += 1) writeFileSync(path.join(root, 'src', `f${index}.ts`), `export const f${index} = 1\n`, 'utf8')
  let officialPayload = 0
  for (let index = 0; index < 8; index += 1) officialPayload += tokens(await official('read', { file_path: `src/f${index}.ts` }))
  const v2 = await call(ctx, 'ops_read', { files: Array.from({ length: 8 }, (_, index) => ({ file_path: `src/f${index}.ts` })) }, agent)
  record('read 8 small files', { officialPayload, v2Payload: tokens(v2.text), officialRequests: 8, v2Requests: 1 })
}

/* --------------------------------------------------------------------- grep */
{
  const officialText = await official('grep', { pattern: 'dispatch', path: 'src' })
  const v2 = await call(ctx, 'ops_grep', { pattern: 'dispatch', path: 'src' }, agent)
  const v1 = renderNative('grep', { pattern: 'dispatch' }, {
    status: 'completed', scanComplete: true, pageComplete: true, scannedFiles: 2, skippedFiles: 0,
    matchedObserved: 116, matchedTotal: 116, truncatedBy: 'none',
    items: [
      ...lines.map((text, index) => ({ path: mainFile, line: index + 1, text })).filter((row) => row.text.includes('dispatch')),
      { path: path.join(root, 'src', 'second.ts'), line: 1, text: 'export const a = dispatch(1)' },
      { path: path.join(root, 'src', 'second.ts'), line: 2, text: 'export const b = dispatch(2)' },
    ],
  })
  record('grep 116 matches', { official: tokens(officialText), v1: tokens(v1), v2: tokens(v2.text) })
}

/* --------------------------------------------------------------------- glob */
{
  const officialText = await official('glob', { pattern: '**/*.ts' })
  const v2 = await call(ctx, 'ops_glob', { pattern: '*.ts' }, agent)
  record('glob 11 files', { official: tokens(officialText), v2: tokens(v2.text) })
}

/* ------------------------------------------------------------- edit argument */
{
  const revision = 'a3f'.repeat(21) + 'b'
  const scene = { file_path: 'src/deep/sample.ts', old_string: 'dispatch(event, 1)', new_string: 'publish(event, 1)' }
  record('edit arguments the model must emit', {
    official: tokens(JSON.stringify(scene)),
    v1: tokens(JSON.stringify({ path: 'src/deep/sample.ts', expectedRevision: revision, edits: [{ oldText: scene.old_string, newText: scene.new_string }] })),
    v2: tokens(JSON.stringify(scene)),
    note: 'v1 also forces a prior read: expectedRevision cannot be guessed',
  })
}

await shutdown(ctx)
process.stdout.write(JSON.stringify(table, null, 2) + '\n')
