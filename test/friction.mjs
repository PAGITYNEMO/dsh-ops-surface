/**
 * Shape friction: the other half of the ledger.
 *
 * `budget.mjs` measures what the surface costs before anything happens. This
 * file measures what the surface costs *when a model uses it the way models
 * actually do*: with a prior about argument names inherited from the host's own
 * tools, from the previous version of this plugin, and from plain habit.
 *
 * A call that the canonical schema would reject but the executor serves costs
 * nothing; the same call on a strict boundary costs a full request (the whole
 * context is re-sent), which at 20k context is ~140× the call itself. So this
 * file classifies every attempt as one of:
 *
 *   direct     the canonical shape; served either way
 *   recovered  not canonical, but served anyway — one request saved
 *   rejected   an error that names a next move (acceptable, but priced)
 *   silent     no error and no result: the worst outcome, and the one the
 *              0.5.x surface produced for a `{file_path}` read
 */
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
process.env.DSH_HOME ??= mkdtempSync(path.join(os.tmpdir(), 'ops-friction-'))

import { boot, call, sections, shutdown } from './harness.mjs'
import { tokens } from './budget.mjs'
import { PARAMETERS, publicName } from '../lib/contract.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'ops-friction-ws-'))
mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
const lines = Array.from({ length: 40 }, (_, index) => `export const v${index} = dispatch(${index})`)
writeFileSync(path.join(root, 'src', 'deep', 'sample.ts'), lines.join('\n') + '\n', 'utf8')
writeFileSync(path.join(root, 'src', 'other.ts'), 'export const other = 1\n', 'utf8')
writeFileSync(path.join(root, 'src', 'editme.ts'), 'alpha beta gamma\n', 'utf8')
writeFileSync(path.join(root, 'src', 'keep.ts'), 'dispatch(0)\ndispatch(1)\n', 'utf8')

/* ------------------------------------------------------------- fixed cost */

const HOST = ['read', 'write', 'edit', 'glob', 'grep']
const fixed = {}
{
  const { ctx, agent } = await boot({ root, withOfficial: true, config: { hideOfficial: false } })
  const schemas = ctx.get('tools').schemas(agent)
  const toolTokens = schemas
    .filter(schema => HOST.includes(schema.name))
    .reduce((sum, schema) => sum + tokens(JSON.stringify({ name: schema.name, description: schema.description, parameters: schema.parameters })), 0)
  const sectionTokens = (await sections(ctx, agent))
    .filter(section => String(section.name).startsWith('tool:'))
    .reduce((sum, section) => sum + tokens(section.text), 0)
  fixed.host = { schema: toolTokens, prompt: sectionTokens, total: toolTokens + sectionTokens }
  await shutdown(ctx)
}
{
  const { ctx, agent } = await boot({ root })
  const schemas = ctx.get('tools').schemas(agent)
  const toolTokens = schemas.reduce((sum, schema) => sum + tokens(JSON.stringify({ name: schema.name, description: schema.description, parameters: schema.parameters })), 0)
  const sectionTokens = (await sections(ctx, agent))
    .filter(section => String(section.name).startsWith('tool:'))
    .reduce((sum, section) => sum + tokens(section.text), 0)
  fixed.surface = { schema: toolTokens, prompt: sectionTokens, total: toolTokens + sectionTokens }
  await shutdown(ctx)
}

/* --------------------------------------------------------- strict boundary */

/** Would a boundary that enforced `PARAMETERS` literally have taken this call? */
function strictReject(tool, args) {
  const schema = PARAMETERS[tool]
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'not an object'
  const properties = schema.properties ?? {}
  for (const key of schema.required ?? []) if (!Object.hasOwn(args, key)) return `missing ${key}`
  for (const key of Object.keys(args)) if (!Object.hasOwn(properties, key)) return `unknown ${key}`
  if (tool === 'read') {
    const entries = args.files
    if (!Array.isArray(entries)) return 'files is not an array'
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') return 'entry is not an object'
      if (typeof entry.file_path !== 'string') return 'entry has no file_path'
      for (const key of Object.keys(entry)) if (!['file_path', 'offset', 'limit', 'fresh'].includes(key)) return `unknown entry key ${key}`
    }
  }
  if (tool === 'grep' && Array.isArray(args.pattern)) return 'pattern is an array'
  if (tool === 'glob' && Array.isArray(args.pattern)) return 'pattern is an array'
  return undefined
}

const INTENTS = [
  { tool: 'read', args: { files: [{ file_path: 'src/deep/sample.ts', limit: 5 }] }, expect: /lines 1-5/, why: 'the canonical shape' },
  { tool: 'edit', args: { file_path: 'src/editme.ts', old_string: 'gamma', new_string: 'GAMMA' }, expect: /edited/, why: 'the canonical shape' },
  { tool: 'glob', args: { pattern: '*.ts' }, expect: /sample\.ts/, why: 'the canonical shape' },
  { tool: 'grep', args: { pattern: 'dispatch', output_mode: 'count' }, expect: /total:/, why: 'the canonical shape' },
  { tool: 'read', args: { file_path: 'src/deep/sample.ts' }, expect: /lines 1-40/, why: 'host-shaped single-file read' },
  { tool: 'read', args: { path: 'src/deep/sample.ts', limit: 5 }, expect: /lines 1-5/, why: '0.5.x path + scalar' },
  { tool: 'read', args: { path: 'src/deep/sample.ts', start_line: 3, end_line: 7 }, expect: /lines 3-7/, why: '0.5.x start/end lines' },
  { tool: 'read', args: { files: 'src/deep/sample.ts' }, expect: /lines 1-40/, why: 'a string where the batch expected an array' },
  { tool: 'write', args: { path: 'out/one.ts', content: 'x\n' }, expect: /created/, why: '0.5.x path on write' },
  { tool: 'edit', args: { path: 'src/editme.ts', oldText: 'alpha', newText: 'ALPHA' }, expect: /edited/, why: '0.5.x oldText/newText' },
  { tool: 'edit', args: { file_path: 'src/editme.ts', old_string: 'beta', new_string: 'BETA', replaceAll: true }, expect: /edited/, why: 'camelCase replaceAll' },
  { tool: 'glob', args: { pattern: ['*.ts', '*.md'] }, expect: /sample\.ts/, why: '0.5.x glob pattern array' },
  { tool: 'glob', args: { glob: '*.ts' }, expect: /sample\.ts/, why: 'a filter under the other tool name' },
  { tool: 'grep', args: { pattern: 'dispatch', glob: ['*.ts'] }, expect: /dispatch\(0\)/, why: '0.5.x glob filter array' },
  { tool: 'grep', args: { pattern: ['dispatch', 'dispatch\\(1\\)'] }, expect: /dispatch\(1\)/, why: 'several patterns in one call' },
  { tool: 'grep', args: { pattern: 'DISPATCH', ignore_case: true }, expect: /dispatch\(0\)/, why: 'grep -i habit' },
  { tool: 'grep', args: { pattern: 'dispatch', limit: 3 }, expect: /dispatch\(0\)/, why: 'limit instead of head_limit' },
  { tool: 'grep', args: { pattern: 'dispatch', mode: 'files' }, expect: /keep\.ts/, why: 'mode instead of output_mode' },
]

const attempts = []
for (const intent of INTENTS) {
  const name = publicName(intent.tool)
  const rejection = strictReject(intent.tool, intent.args)
  // A fresh host per attempt: the observation ledger folds a repeated read into
  // a pointer, which is correct behaviour but would hide the range semantics
  // this file is measuring.
  const { ctx, agent } = await boot({ root })
  let outcome = 'direct'
  let detail = ''
  try {
    const { text } = await call(ctx, name, intent.args, agent)
    const failed = /^(read|write|edit|glob|grep): [A-Z_]+ —/.test(text)
    if (text.trim() === '') { outcome = 'silent'; detail = 'empty result with no error' }
    else if (failed) { outcome = rejection === undefined ? 'error' : 'rejected'; detail = text.split('\n')[0] }
    else if (!intent.expect.test(text)) { outcome = 'wrong'; detail = text.split('\n')[0] }
    else outcome = rejection === undefined ? 'direct' : 'recovered'
  } catch (error) {
    outcome = 'threw'
    detail = String(error?.message ?? error)
  } finally { await shutdown(ctx) }
  attempts.push({ call: name, why: intent.why, strict: rejection ?? 'accepted', outcome, detail })
}

/* --------------------------------------------------------------- summary */

const count = kind => attempts.filter(attempt => attempt.outcome === kind).length
const summary = {
  attempts: attempts.length,
  direct: count('direct'),
  recovered: count('recovered'),
  rejected: count('rejected'),
  silent: count('silent'),
  wrong: count('wrong'),
  threw: count('threw'),
}
const CONTEXT = 20_000
summary.requestsSaved = summary.recovered
summary.tokensSavedAt20k = summary.recovered * CONTEXT
summary.fixedCostRatio = +(fixed.surface.total / fixed.host.total).toFixed(2)

process.stdout.write(JSON.stringify({ fixed, summary, attempts }, null, 2) + '\n')
if (summary.silent > 0 || summary.wrong > 0 || summary.threw > 0) {
  process.stderr.write(`\nshape friction gate failed: ${summary.silent} silent, ${summary.wrong} wrong, ${summary.threw} threw\n`)
  process.exit(1)
}
