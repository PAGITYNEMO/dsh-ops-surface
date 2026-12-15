/**
 * Renderers: the only text the model ever sees.
 *
 * One rule governs every branch — **encode the exception, stay silent about the
 * rule**. A successful read says where and what, never that it is complete. A
 * mutation receipt says what changed in lines, never restates the contract. A
 * failure is one line: code, cause, next move, and only then whether a retry is
 * safe. The 0.5.x renderer printed `complete=true; TruncatedBy: none` on every
 * successful call (19 tokens that carry no information) and a 64-hex revision on
 * every header (~43 tokens) — the revision exists only because the argument
 * grammar demanded it back.
 *
 * Continuation is the one place where extra bytes earn their keep. A truncated
 * body ends with `[+98 lines; offset=401]`: the number and the argument that
 * resumes it, in the model's own vocabulary. It is derived from the body, not a
 * serialised handle, so it costs six tokens instead of sixty.
 * @module dsh-ops-surface/render
 */
import type { ContentBlock } from './host.js'

type Row = Record<string, unknown>
const row = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(row) : [])
const int = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])
const block = (body: string): ContentBlock[] => [{ type: 'text', text: body }]

/** State that a scan stopped early; silence here would turn a partial scan into "no matches". */
function scanFact(value: Row): string {
  if (value.scanTruncated !== true) return ''
  const limit = int(value.scanLimit)
  return limit === undefined ? 'scan truncated' : `scan stopped after ${limit} files`
}

/** One line per failure. The `fix` clause is present only when the plugin knows one. */
export function failureLine(prefix: string, error: unknown): string {
  if (!row(error)) return `${prefix}: ERROR — no detail.`
  const code = text(error.code) || 'ERROR'
  const message = text(error.message).replace(/\.$/, '')
  const fix = text(error.fix).replace(/\.$/, '')
  return `${prefix}: ${code} — ${message}${fix === '' ? '.' : `. ${fix}.`}`
}

/** Semantic changes the normaliser made, one bracketed line each. */
function notes(value: Row): string {
  const list = Array.isArray(value.notes) ? value.notes.filter((note): note is string => typeof note === 'string') : []
  return list.length === 0 ? '' : `${list.map(note => `[${note}]`).join('\n')}\n`
}

function readFile(file: Row): string {
  const name = text(file.file_path) || '(unknown)'
  const error = file.error
  if (row(error)) return failureLine(name, error)
  const lineCount = int(file.lineCount) ?? 0
  const offset = int(file.offset) ?? 1
  const lines = Array.isArray(file.lines) ? file.lines.map(text) : []
  if (lineCount === 0) return `${name} (empty)`
  const end = int(file.end) ?? offset + Math.max(0, lines.length - 1)
  const header = `${name} (lines ${offset}-${Math.max(offset, end)} of ${lineCount})`
  const unchanged = text(file.unchangedAt)
  if (unchanged !== '') return `${header} unchanged since call ${unchanged}; fresh:true to re-read`
  const body = lines.map((line, index) => `${offset + index}: ${line}`).join('\n')
  const omitted = lineCount - end
  const tail = file.truncated === true && omitted > 0 ? `\n[+${omitted} lines; offset=${end + 1}]` : ''
  return `${header}\n${body}${tail}`
}

function read(value: Row): string {
  if (row(value.error)) return failureLine('read', value.error)
  return notes(value) + rows(value.files).map(readFile).join('\n\n')
}

const lineCount = (count: number): string => `${count} line${count === 1 ? '' : 's'}`

function write(value: Row): string {
  if (row(value.error)) return failureLine(text(value.file_path) || 'write', value.error)
  const name = text(value.file_path) || '(unknown)'
  const after = int(value.linesAfter) ?? 0
  if (value.created === true) return `${notes(value)}${name} created (${lineCount(after)})`
  const before = value.linesBefore === null ? undefined : int(value.linesBefore)
  return `${notes(value)}${before === undefined ? `${name} written (${lineCount(after)})` : `${name} written (${before} → ${after} lines)`}`
}

function edit(value: Row): string {
  if (row(value.error)) return failureLine(text(value.file_path) || 'edit', value.error)
  const name = text(value.file_path) || '(unknown)'
  const replacements = int(value.replacements) ?? 0
  return `${notes(value)}${name} edited (${int(value.linesBefore) ?? 0} → ${int(value.linesAfter) ?? 0} lines, ${replacements} replacement${replacements === 1 ? '' : 's'})`
}

function glob(value: Row): string {
  if (row(value.error)) return failureLine('glob', value.error)
  const prefix = notes(value)
  const paths = list(value.paths)
  const scan = scanFact(value)
  if (paths.length === 0) {
    return prefix + (scan === '' ? 'no files matched' : `no files matched in the scanned subset; ${scan}; narrow the pattern or path`)
  }
  const more = int(value.more) ?? 0
  const tail: string[] = []
  if (more > 0) tail.push(`+${more} more paths matched`)
  if (scan !== '') tail.push(scan)
  const suffix = tail.length === 0 ? '' : `\n[${tail.join('; ')}${more > 0 || scan !== '' ? '; narrow the pattern or path' : ''}]`
  return prefix + paths.join('\n') + suffix
}

function grep(value: Row): string {
  if (row(value.error)) return failureLine('grep', value.error)
  const prefix = notes(value)
  const mode = text(value.output_mode) || 'content'
  const total = int(value.total) ?? 0
  const scan = scanFact(value)
  if (total === 0) {
    return prefix + (scan === '' ? 'no matches' : `no matches in the scanned subset; ${scan}; narrow path or include`)
  }
  const files = int(value.files) ?? 0
  const shown = int(value.shown) ?? 0
  if (mode === 'files') {
    const paths = list(value.paths)
    const hidden = files - shown
    const extra = `\n[+${hidden} more files]`
    const suffix = (hidden > 0 ? extra : '') + (scan === '' ? '' : `\n[${scan}; narrow path or include]`)
    return prefix + paths.join('\n') + suffix
  }
  if (mode === 'count') {
    const counts = rows(value.counts).map(entry => `${text(entry.file_path)}: ${int(entry.count) ?? 0}`)
    const hidden = files - shown
    const suffix = (hidden > 0 ? ` [+${hidden} more files]` : '') + (scan === '' ? '' : `\n[${scan}; narrow path or include]`)
    return prefix + `${counts.join('\n')}\ntotal: ${total}${suffix}`
  }
  // Grouped by file so a path is paid once per file, not once per matching line.
  const out: string[] = []
  let current = ''
  for (const match of rows(value.matches)) {
    const file = text(match.file_path)
    if (file !== current) { current = file; out.push(out.length === 0 ? file : `\n${file}`) }
    out.push(`${int(match.line) ?? 0}: ${text(match.text)}`)
  }
  if (value.truncated === true) out.push(`[${total} matches in ${files} files; ${shown} shown${scan === '' ? '' : `; ${scan}; narrow path or include`}]`)
  return prefix + out.join('\n')
}

/** Render one tool's canonical value. Total: never throws, whatever the value. */
export function render(tool: string, value: unknown): ContentBlock[] {
  if (!row(value)) return block('[no result]')
  switch (tool) {
    case 'read': return block(read(value))
    case 'write': return block(write(value))
    case 'edit': return block(edit(value))
    case 'glob': return block(glob(value))
    case 'grep': return block(grep(value))
    default: return block(JSON.stringify(value))
  }
}
