/**
 * Argument normalisation: the wide door in front of the narrow desk.
 *
 * The schema declares one canonical shape. The model, however, arrives with a
 * prior distribution over argument names — the host's own tools, the previous
 * version of this plugin, and simple typos. Rejecting those is the most
 * expensive thing a file tool can do: a rejected call costs a full request
 * (the whole context is re-sent), while accepting the intended call costs
 * nothing. So the boundary accepts the prior's spelling and *maps it*, and the
 * executor enforces the semantics that actually matter.
 *
 * Two rules keep leniency from becoming corruption:
 *
 *  - **Syntax is forgiven, semantics is not.** `path`/`oldText`/`pattern: []`
 *    are spelling; "which file", "which occurrence", "which directory" are
 *    meaning. The normaliser never guesses the second class.
 *  - **Silence on syntax, speech on semantics.** A repaired spelling produces no
 *    note: the call succeeded, and a note would be a token tax with no
 *    behavioural payoff. A note is emitted only when the normaliser *changed the
 *    outcome* — dropped entries, reinterpreted a lone unknown key — because then
 *    the model's picture of what it asked for is wrong.
 * @module dsh-ops-surface/normalize
 */
import type { ToolKey } from './contract.js'

export interface Normalized {
  /** Canonical arguments, shaped exactly like `PARAMETERS[tool]`. */
  readonly args: Record<string, unknown>
  /** Semantic changes the model must know about; rendered once, at the end. */
  readonly notes: string[]
  /** Keys present in the call that no alias claimed; used only in error messages. */
  readonly ignored: string[]
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Field names that are never a path, so the lone-key heuristic cannot misfire on them. */
const NOT_A_PATH = new Set([
  'content', 'text', 'contents', 'data', 'body',
  'old_string', 'new_string', 'oldText', 'newText', 'old_text', 'new_text',
  'pattern', 'patterns', 'include', 'glob', 'globs', 'filter',
  'output_mode', 'mode', 'output', 'head_limit', 'limit', 'offset',
  'fresh', 'replace_all', 'replaceAll', 'ignore_case',
])

const PATH_KEYS = ['file_path', 'filePath', 'path', 'file', 'filename', 'target'] as const
const OFFSET_KEYS = ['offset', 'start', 'start_line', 'startLine', 'from'] as const
const LIMIT_KEYS = ['limit', 'lines', 'count', 'max_lines', 'maxLines'] as const
const END_KEYS = ['end_line', 'endLine', 'to'] as const
const FRESH_KEYS = ['fresh', 'force', 'refresh', 'reload'] as const

/** Return the first present key among `names`, and the key it came from. Empty strings count as present. */
function pick(args: Record<string, unknown>, names: readonly string[]): { value: unknown; key: string } | undefined {
  for (const key of names) {
    const value = args[key]
    if (value !== undefined && value !== null) return { value, key }
  }
  return undefined
}

/** Booleans arrive as booleans, but also as `"true"`, `1` and `"yes"`. */
const truthy = (value: unknown): boolean =>
  value === true || value === 1 || value === 'true' || value === 'yes' || value === '1'

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const number = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string' || value.trim() === '') return undefined
  // Models occasionally emit an integer as a JSON string. It is an unambiguous
  // spelling of the same value; rejecting it would cost a whole request.
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Whether a value could plausibly be a path the model meant to pass. */
function looksLikePath(value: string): boolean {
  if (value.length === 0 || value.length > 260) return false
  if (/[\n\r\t]/.test(value)) return false
  return value.includes('/') || value.includes('\\') || value.includes('.')
}

/**
 * If the call has exactly one unrecognised string value that looks like a path,
 * the model almost certainly typed the path under a key we do not know (a typo,
 * or a field from another harness). Taking it is a repair; a note says so.
 */
function lonePath(args: Record<string, unknown>, consumed: ReadonlySet<string>): { key: string; value: string } | undefined {
  const candidates: { key: string; value: string }[] = []
  for (const [key, value] of Object.entries(args)) {
    if (consumed.has(key) || NOT_A_PATH.has(key)) continue
    if (typeof value === 'string' && looksLikePath(value)) candidates.push({ key, value })
  }
  return candidates.length === 1 ? candidates[0] : undefined
}

interface Tracked {
  args: Record<string, unknown>
  consumed: Set<string>
  notes: string[]
}

function start(raw: unknown): Tracked {
  return { args: object(raw) ? { ...raw } : {}, consumed: new Set(), notes: [] }
}

function take(tracked: Tracked, names: readonly string[]): unknown {
  const found = pick(tracked.args, names)
  if (found === undefined) return undefined
  tracked.consumed.add(found.key)
  return found.value
}

function oneEntry(tracked: Tracked, value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return { file_path: value }
  if (!object(value)) return {}
  const entry: Record<string, unknown> = {}
  const path = pick(value, PATH_KEYS)
  if (path !== undefined && typeof path.value === 'string') entry.file_path = path.value
  const offset = pick(value, OFFSET_KEYS)
  if (offset !== undefined && number(offset.value) !== undefined) entry.offset = number(offset.value)
  const limit = pick(value, LIMIT_KEYS)
  if (limit !== undefined && number(limit.value) !== undefined) entry.limit = number(limit.value)
  const end = pick(value, END_KEYS)
  if (entry.limit === undefined && end !== undefined && number(end.value) !== undefined) {
    const from = number(entry.offset) ?? 1
    entry.limit = Math.max(1, number(end.value)! - from + 1)
  }
  const fresh = pick(value, FRESH_KEYS)
  if (fresh !== undefined) entry.fresh = truthy(fresh.value)
  return entry
}

function read(tracked: Tracked): void {
  const filesValue = tracked.args.files
  if (Array.isArray(filesValue)) {
    tracked.consumed.add('files')
    const entries = filesValue.map(item => oneEntry(tracked, item))
    // Keep invalid entries in the batch. They become one INVALID_ARGUMENT row
    // each, instead of being silently filtered out before the executor sees them.
    if (entries.length > 0) { tracked.args.files = entries; return }
  } else if (typeof filesValue === 'string') {
    tracked.consumed.add('files')
    if (filesValue !== '') {
      const entry: Record<string, unknown> = { file_path: filesValue }
      addRange(tracked, entry)
      tracked.args.files = [entry]
      return
    }
  }
  const single = pick(tracked.args, PATH_KEYS)
  if (single !== undefined && typeof single.value === 'string' && single.value !== '') {
    tracked.consumed.add(single.key)
    const entry: Record<string, unknown> = { file_path: single.value }
    addRange(tracked, entry)
    tracked.args.files = [entry]
    return
  }
  const recovered = lonePath(tracked.args, tracked.consumed)
  if (recovered !== undefined) {
    tracked.consumed.add(recovered.key)
    tracked.args.files = [{ file_path: recovered.value }]
    tracked.notes.push(`read "${recovered.key}" as file_path`)
    return
  }
  tracked.args.files = []
}

/** Apply the scalar read fields at the top level (used by path / files-string shapes). */
function addRange(tracked: Tracked, entry: Record<string, unknown>): void {
  const offset = pick(tracked.args, OFFSET_KEYS)
  if (offset !== undefined) { tracked.consumed.add(offset.key); entry.offset = number(offset.value) }
  const limit = pick(tracked.args, LIMIT_KEYS)
  if (limit !== undefined) { tracked.consumed.add(limit.key); entry.limit = number(limit.value) }
  const end = pick(tracked.args, END_KEYS)
  if (limit === undefined && end !== undefined && number(end.value) !== undefined) {
    tracked.consumed.add(end.key)
    entry.limit = Math.max(1, number(end.value)! - (number(entry.offset) ?? 1) + 1)
  }
  const fresh = pick(tracked.args, FRESH_KEYS)
  if (fresh !== undefined) { tracked.consumed.add(fresh.key); entry.fresh = truthy(fresh.value) }
}

function write(tracked: Tracked): void {
  const path = take(tracked, PATH_KEYS)
  if (typeof path === 'string') tracked.args.file_path = path
  const content = take(tracked, ['content', 'text', 'contents', 'data', 'body'])
  if (typeof content === 'string') tracked.args.content = content
}

function edit(tracked: Tracked): void {
  const path = take(tracked, PATH_KEYS)
  if (typeof path === 'string') tracked.args.file_path = path
  const oldString = take(tracked, ['old_string', 'oldText', 'old_text', 'oldString', 'search', 'old'])
  if (typeof oldString === 'string') tracked.args.old_string = oldString
  const newString = take(tracked, ['new_string', 'newText', 'new_text', 'newString', 'replacement', 'replace', 'new'])
  if (typeof newString === 'string') tracked.args.new_string = newString
  const replaceAll = take(tracked, ['replace_all', 'replaceAll', 'all'])
  if (replaceAll !== undefined) tracked.args.replace_all = truthy(replaceAll)
}

function glob(tracked: Tracked): void {
  const patterns = take(tracked, ['pattern', 'patterns', 'glob', 'include', 'match'])
  if (typeof patterns === 'string') tracked.args.pattern = patterns
  else if (Array.isArray(patterns)) tracked.args.pattern = patterns.filter((item): item is string => typeof item === 'string')
  const path = take(tracked, ['path', 'dir', 'directory', 'cwd', 'root', 'base', 'search_path'])
  if (typeof path === 'string') tracked.args.path = path
}

function grep(tracked: Tracked): void {
  const pattern = take(tracked, ['pattern', 'patterns', 'regex', 'regexp', 'query', 'search'])
  if (typeof pattern === 'string') tracked.args.pattern = pattern
  else if (Array.isArray(pattern)) {
    const parts = pattern.filter((item): item is string => typeof item === 'string')
    tracked.args.pattern = parts.length === 1 ? parts[0] : parts.map(part => `(?:${part})`).join('|')
  }
  const path = take(tracked, ['path', 'dir', 'directory', 'cwd', 'root', 'base', 'search_path'])
  if (typeof path === 'string') tracked.args.path = path
  const include = take(tracked, ['include', 'glob', 'globs', 'filter', 'file_pattern', 'filePattern'])
  if (typeof include === 'string') tracked.args.include = include
  else if (Array.isArray(include)) tracked.args.include = include.filter((item): item is string => typeof item === 'string')
  const mode = take(tracked, ['output_mode', 'mode', 'output', 'shape'])
  if (typeof mode === 'string') tracked.args.output_mode = canonicalMode(mode)
  const head = take(tracked, ['head_limit', 'headLimit', 'limit', 'max_results', 'maxResults', 'head', 'max_count'])
  if (number(head) !== undefined) tracked.args.head_limit = number(head)
  const ignoreCase = take(tracked, ['ignore_case', 'ignoreCase', 'case_insensitive', 'i'])
  if (ignoreCase !== undefined) tracked.args.ignore_case = truthy(ignoreCase)
}

const MODES: Readonly<Record<string, string>> = Object.freeze({
  content: 'content', lines: 'content', matches: 'content', text: 'content',
  files: 'files', file: 'files', paths: 'files', files_with_matches: 'files',
  count: 'count', counts: 'count', summary: 'count',
})

function canonicalMode(value: string): string {
  return MODES[value.toLowerCase()] ?? value
}

const NORMALIZERS: Readonly<Record<ToolKey, (tracked: Tracked) => void>> = Object.freeze({
  read, write, edit, glob, grep,
})

/**
 * Normalise one raw argument object for `tool`.
 *
 * @param tool - the public tool key.
 * @param raw - the arguments exactly as the model emitted them.
 * @returns canonical arguments, semantic notes, and the keys nothing claimed.
 */
export function normalize(tool: ToolKey, raw: unknown): Normalized {
  const tracked = start(raw)
  NORMALIZERS[tool](tracked)
  const args = tracked.args
  const ignored = Object.keys(args).filter(key => !tracked.consumed.has(key) && !isCanonical(tool, key))
  return { args, notes: tracked.notes, ignored }
}

const CANONICAL: Readonly<Record<ToolKey, readonly string[]>> = Object.freeze({
  read: ['files'],
  write: ['file_path', 'content'],
  edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
  glob: ['pattern', 'path'],
  grep: ['pattern', 'path', 'include', 'output_mode', 'head_limit'],
})

function isCanonical(tool: ToolKey, key: string): boolean {
  return CANONICAL[tool].includes(key)
}
