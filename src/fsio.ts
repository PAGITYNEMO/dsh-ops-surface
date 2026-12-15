/**
 * Filesystem primitives. No host imports, no model-facing text: everything here
 * is pure I/O and path arithmetic, so it can be tested without a host.
 * @module dsh-ops-surface/fsio
 */
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Agent } from './host.js'

/** Directories never walked. Both are large, generated and never the answer. */
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', '.hg', '.svn'])
/** A read larger than this is refused instead of buffered. */
export const MAX_READ_BYTES = 8 * 1024 * 1024
/** A grep skips files larger than this: a hit inside them is not worth the scan. */
export const MAX_SEARCH_BYTES = 2 * 1024 * 1024
/** A single write is capped before it can become a giant request/disk event. */
export const MAX_WRITE_BYTES = 2 * 1024 * 1024

/** Physical newline style detected in an existing file. */
export type EolStyle = '\n' | '\r\n'
/** Text encodings this surface can read, and therefore preserve across an edit. */
export type TextEncoding = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be'

export interface TextFile {
  readonly abs: string
  readonly text: string
  readonly bytes: number
  readonly revision: string
  /** Encoding to use when rewriting the file after an edit. */
  readonly encoding: TextEncoding
  /** Dominant newline style; undefined for a one-line file with no newline. */
  readonly eol: EolStyle | undefined
  /** True only for grep's deliberately lenient view of invalid UTF-8. */
  readonly invalidUtf8: boolean
}

/** The session working directory, the base for every relative path. */
export function sessionRoot(agent: Agent | undefined): string {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? path.resolve(cwd) : process.cwd()
}

/** Resolve a model-supplied path against the session root. */
export function resolveIn(root: string, target: string): string {
  return path.resolve(root, target)
}

/** Lexical containment; the realpath check below catches symlink escapes. */
export function insideRoot(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Credential stores are not project files, whatever the path authority says. */
const CREDENTIAL_DIRECTORIES = new Set([
  '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.password-store',
])
const CREDENTIAL_FILES = new Set([
  '.netrc', '.npmrc', '.pypirc', '.git-credentials',
  '.credentials.yaml', '.credentials.yml', '.credentials.json',
])
const CREDENTIAL_CONFIGS = new Set(['gcloud', 'gh', 'op'])

/** Whether a path names a credential store the file surface must not read or write. */
export function credentialPath(abs: string): boolean {
  const parts = path.resolve(abs).split(path.sep).join('/').toLowerCase().split('/').filter(Boolean)
  if (parts.some(part => CREDENTIAL_DIRECTORIES.has(part))) return true
  if (parts.some(part => CREDENTIAL_FILES.has(part))) return true
  const config = parts.indexOf('.config')
  if (config >= 0 && CREDENTIAL_CONFIGS.has(parts[config + 1] ?? '')) return true
  return /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/.test(parts.at(-1) ?? '')
}

/**
 * Read fence: credentials are always refused; a symlink may not leave the
 * session workspace. A direct absolute path outside the workspace remains
 * readable, matching the host's OS-readable read semantics.
 */
export async function assertReadable(root: string, abs: string): Promise<void> {
  if (credentialPath(abs)) {
    throw tagged('CREDENTIAL_DENIED', `"${displayPath(root, abs)}" is a credential store`, 'Choose a project file; credential reads are outside this surface.')
  }
  let info
  try { info = await lstat(abs) } catch { return }
  let target: string
  try { target = await realpath(abs) } catch {
    if (info.isSymbolicLink()) {
      throw tagged('SYMLINK_ESCAPE', `"${displayPath(root, abs)}" is an unreadable symlink`, 'Read the target directly only if it is a project file.')
    }
    return
  }
  // Resolve before checking the credential store too: a harmless-looking link or
  // junction must not become a way into `.ssh` or a DSH credentials file.
  if (credentialPath(target)) {
    throw tagged('CREDENTIAL_DENIED', `"${displayPath(root, abs)}" resolves to a credential store`, 'Choose a project file; credential reads are outside this surface.')
  }
  // Only paths that are lexically inside the workspace can be symlink escapes.
  // A direct absolute path outside the workspace keeps the host's OS-readable
  // read semantics. `realpath(root)` prevents a symlinked workspace root itself
  // from being mistaken for an escape.
  if (insideRoot(root, abs)) {
    let realRoot = path.resolve(root)
    try { realRoot = await realpath(root) } catch { /* missing root: fall back to the lexical one */ }
    if (!insideRoot(realRoot, target)) {
      throw tagged('SYMLINK_ESCAPE', `"${displayPath(root, abs)}" resolves outside the session workspace`, 'Do not use a link or junction to cross the workspace boundary; read a project file instead.')
    }
  }
}

/**
 * Canonicalize a write target even when it does not exist yet: resolve the
 * nearest existing ancestor with realpath, then append the missing tail. This
 * rejects a symlinked parent that points outside the workspace before the file
 * is created, while still allowing new nested directories inside it.
 */
export async function canonicalTarget(abs: string): Promise<string> {
  let current = path.resolve(abs)
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolved = await realpath(current)
      return tail.length === 0 ? resolved : path.join(resolved, ...tail.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(abs)
      tail.push(path.basename(current))
      current = parent
    }
  }
  return path.resolve(abs)
}

/**
 * The write fence. `undefined` roots means the host exposes no policy: the
 * caller preserves the legacy "no policy still serves mutations" behavior.
 * An empty array means a policy exists but authorizes no writable root.
 */
export async function assertWritable(root: string, abs: string, roots: readonly string[] | undefined): Promise<string> {
  if (credentialPath(abs)) {
    throw tagged('CREDENTIAL_DENIED', `"${displayPath(root, abs)}" is a credential store`, 'Choose a project file; credential writes are outside this surface.')
  }
  const target = await canonicalTarget(abs)
  if (credentialPath(target)) {
    throw tagged('CREDENTIAL_DENIED', `"${displayPath(root, abs)}" resolves to a credential store`, 'Choose a project file; credential writes are outside this surface.')
  }
  // No host policy is still a credential fence; only the workspace fence is absent.
  if (roots === undefined) return target
  if (roots.length === 0) {
    throw tagged('DENIED', `"${displayPath(root, abs)}" is outside the writable roots`, 'Write inside the session workspace; ask the operator for full access if required.')
  }
  const resolvedRoots = await Promise.all(roots.map(async candidate => {
    try { return await realpath(candidate) } catch { return path.resolve(candidate) }
  }))
  if (!resolvedRoots.some(candidate => insideRoot(candidate, target))) {
    throw tagged('DENIED', `"${displayPath(root, abs)}" is outside the writable roots`, 'Write inside the session workspace; do not use .. or an absolute path outside it.')
  }
  return target
}

/**
 * Render an absolute path the way the model should see it: relative and
 * forward-slashed when it lives under the session root, absolute otherwise.
 */
export function displayPath(root: string, abs: string): string {
  const relative = path.relative(root, abs)
  if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/')
  if (relative === '') return '.'
  return abs.split(path.sep).join('/')
}

/** SHA-256 of the exact bytes, lowercase hex. The only revision identity used. */
export function revisionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Bytes are treated as binary when a NUL appears early, matching the host's rule of thumb. */
export function looksBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8000)
  for (let index = 0; index < limit; index += 1) if (bytes[index] === 0) return true
  return false
}

/** Name the format so the error can suggest the converter, not just say "binary". */
function binaryKind(bytes: Uint8Array): string {
  const ascii = (from: number, to: number): string => Buffer.from(bytes.subarray(from, to)).toString('latin1')
  if (ascii(0, 4) === '%PDF') return 'a PDF'
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'a PNG image'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'a JPEG image'
  if (ascii(0, 3) === 'GIF') return 'a GIF image'
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5)) return 'a zip archive'
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'a gzip archive'
  if (bytes[0] === 0x7f && ascii(1, 4) === 'ELF') return 'a binary executable'
  return 'binary'
}

/**
 * Decode a file as text when it *is* text.
 *
 * A BOM is not an error: UTF-16 files are read correctly instead of being
 * refused, which turns a whole class of "binary" failures into content at zero
 * fixed cost. Only genuinely non-text bytes are rejected, and the message names
 * the format so the next move is obvious.
 */
function decodeUtf8(bytes: Uint8Array): { text: string; valid: boolean } {
  const text = Buffer.from(bytes).toString('utf8')
  // Buffer#toString replaces malformed sequences with U+FFFD instead of
  // throwing. Round-tripping catches that: a replacement character would
  // otherwise be written back as EF BF BD and quietly destroy a legacy-codepage
  // (GBK, Latin-1, ...) file.
  return { text, valid: Buffer.from(text, 'utf8').equals(Buffer.from(bytes)) }
}

export function decodeText(bytes: Uint8Array): { text: string; encoding?: TextEncoding; binary?: string; invalidUtf8?: boolean } {
  // Known container formats first: a PDF or an archive can be NUL-free for its
  // first page, so the NUL heuristic alone would decode it as mojibake.
  const kind = binaryKind(bytes)
  if (kind !== 'binary') return { text: '', binary: kind }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const decoded = decodeUtf8(bytes.subarray(3))
    return { text: decoded.text, encoding: 'utf8-bom', ...(decoded.valid ? {} : { invalidUtf8: true }) }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    if (((bytes.length - 2) & 1) !== 0) return { text: '', binary: 'malformed UTF-16LE text' }
    return { text: Buffer.from(bytes.subarray(2)).toString('utf16le'), encoding: 'utf16le' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    if (((bytes.length - 2) & 1) !== 0) return { text: '', binary: 'malformed UTF-16BE text' }
    const swapped = Buffer.from(bytes.subarray(2))
    swapped.swap16()
    return { text: swapped.toString('utf16le'), encoding: 'utf16be' }
  }
  if (looksBinary(bytes)) return { text: '', binary: binaryKind(bytes) }
  const decoded = decodeUtf8(bytes)
  return { text: decoded.text, encoding: 'utf8', ...(decoded.valid ? {} : { invalidUtf8: true }) }
}

/** Dominant physical newline style, or undefined when there is no newline to follow. */
export function eolStyle(text: string): EolStyle | undefined {
  const crlf = text.split('\r\n').length - 1
  const newlines = text.split('\n').length - 1
  const lf = newlines - crlf
  if (crlf === 0 && lf === 0) return undefined
  return crlf >= lf ? '\r\n' : '\n'
}

/**
 * Rewrite every physical newline in `text` to `eol`. Used only after the exact
 * requested spelling failed to match (or for a replacement that is about to be
 * inserted into a file with a known newline style); the caller announces it.
 */
export function adoptEol(text: string, eol: EolStyle): string {
  const lf = text.replace(/\r\n/g, '\n')
  if (!lf.includes('\n')) return text
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf
}

/** Split text into physical lines. LF is the only boundary; a final LF adds no line. */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Read one file as UTF-8 text with its revision. Throws tagged errors for the caller to classify. */
export async function readTextFile(abs: string, maxBytes: number = MAX_READ_BYTES, allowInvalidUtf8 = false): Promise<TextFile> {
  const info = await stat(abs)
  if (info.isDirectory()) throw tagged('EISDIR', `"${abs}" is a directory; use ops_glob or ops_grep`)
  if (!info.isFile()) throw tagged('ENOTFILE', `"${abs}" is not a regular file`)
  if (info.size > maxBytes) throw tagged('TOO_LARGE', `"${abs}" is ${info.size} bytes; read a narrower path or use ops_grep`)
  const bytes = await readFile(abs)
  const decoded = decodeText(bytes)
  if (decoded.binary !== undefined) {
    throw tagged('BINARY', `"${abs}" is ${decoded.binary}; text tools cannot read it`, 'Convert it to UTF-8 first (for a PDF: pdftotext; for an archive: extract the member).')
  }
  if (decoded.invalidUtf8 === true && !allowInvalidUtf8) {
    throw tagged('ENCODING', `"${abs}" is not valid UTF-8 text`, 'These tools read UTF-8 and BOM-marked UTF-16 only. Convert this file to UTF-8, then retry.')
  }
  const encoding = decoded.encoding ?? 'utf8'
  return {
    abs, text: decoded.text, bytes: bytes.length, revision: revisionOf(bytes), encoding, eol: eolStyle(decoded.text),
    invalidUtf8: decoded.invalidUtf8 === true,
  }
}

/** Encode text in the requested storage form. New files always use plain UTF-8. */
export function encodeText(content: string, encoding: TextEncoding = 'utf8'): Buffer {
  if (encoding === 'utf8') return Buffer.from(content, 'utf8')
  const withBom = content.startsWith('\ufeff') ? content : `\ufeff${content}`
  if (encoding === 'utf8-bom') return Buffer.from(withBom, 'utf8')
  if (encoding === 'utf16le') return Buffer.from(withBom, 'utf16le')
  const bytes = Buffer.from(withBom, 'utf16le')
  bytes.swap16()
  return bytes
}

/** Write text atomically, creating missing parent directories. */
export async function writeTextFile(abs: string, content: string, encoding: TextEncoding = 'utf8'): Promise<{ bytes: number; revision: string }> {
  const bytes = encodeText(content, encoding)
  if (bytes.length > MAX_WRITE_BYTES) {
    throw tagged('TOO_LARGE', `content is ${bytes.length} bytes; the write cap is ${MAX_WRITE_BYTES} bytes`, 'Split the write into smaller files or streams.')
  }
  const directory = path.dirname(abs)
  await mkdir(directory, { recursive: true })
  let mode: number | undefined
  try { const info = await stat(abs); if (info.isFile()) mode = info.mode & 0o777 } catch { /* new file */ }
  const temp = path.join(directory, `.${path.basename(abs)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temp, bytes, { mode: mode ?? 0o600 })
    try {
      await rename(temp, abs)
    } catch (error) {
      // Windows can refuse to replace an existing target from a temp path.
      // Move the old file aside instead of unlinking it: if the replacement
      // still fails, restore the original rather than leaving nothing behind.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error
      const backup = path.join(directory, `.${path.basename(abs)}.${process.pid}.${randomBytes(6).toString('hex')}.bak`)
      let movedAside = false
      try {
        await rename(abs, backup)
        movedAside = true
      } catch (moveError) {
        if ((moveError as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      try {
        await rename(temp, abs)
      } catch (retryError) {
        if (movedAside) await rename(backup, abs).catch(() => {})
        throw retryError
      }
      if (movedAside) await unlink(backup).catch(() => {})
    }
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  return { bytes: bytes.length, revision: revisionOf(bytes) }
}

/** A domain error carrying a stable code the renderer prints verbatim. */
export interface TaggedError extends Error {
  readonly code: string
}
export function tagged(code: string, message: string, fix?: string): TaggedError {
  const error = new Error(message) as Error & { code: string; fix?: string }
  error.code = code
  if (fix !== undefined) (error as Error & { fix?: string }).fix = fix
  return error as TaggedError
}

/**
 * Translate a glob into an anchored regular expression.
 *
 * Supported: `**` (any depth), `*` (within a segment), `?`, `{a,b}` alternation.
 * A pattern with no `/` matches a basename at any depth, which is what a model
 * writing `*.md` means.
 */
export function globToRegExp(pattern: string): RegExp {
  const anchoredAtDepth = !pattern.includes('/')
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') { index += 1; source += '(?:[^/]+/)*' } else source += '.*'
      } else source += '[^/]*'
    } else if (char === '?') source += '[^/]'
    else if (char === '{') {
      const close = pattern.indexOf('}', index)
      if (close === -1) source += '\\{'
      else {
        source += `(?:${pattern.slice(index + 1, close).split(',').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`
        index = close
      }
    } else source += char.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  const prefix = anchoredAtDepth ? '(?:.*/)?' : ''
  return new RegExp(`^${prefix}${source}$`)
}

/**
 * Walk regular files below a root, depth-first, skipping heavy directories and
 * every symlink. Sorted for deterministic output.
 */
export async function walkFiles(root: string, limit: number): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = []
  let truncated = false
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      if (credentialPath(abs)) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        stack.push(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (files.length >= limit) { truncated = true; return { files, truncated } }
      files.push(abs)
    }
  }
  return { files, truncated }
}

/** Match one absolute path against a glob expressed relative to `base`. */
export function matchesGlob(base: string, abs: string, regex: RegExp): boolean {
  const relative = path.relative(base, abs).split(path.sep).join('/')
  return regex.test(relative)
}
