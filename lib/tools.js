import { DESCRIPTIONS, OUTPUT_SCHEMA, PARAMETERS, publicName, TOOL_NAMES } from './contract.js';
import { render } from './render.js';
import { normalize } from './normalize.js';
import { adoptEol, assertReadable, assertWritable, canonicalTarget, displayPath, globToRegExp, matchesGlob, readTextFile, resolveIn, sessionRoot, splitLines, tagged, walkFiles, writeTextFile, MAX_SEARCH_BYTES, } from './fsio.js';
import { stat } from 'node:fs/promises';
const DEFAULT_READ_LINES = 2000;
const MAX_READ_LINES = 2000;
/** One file may not return more than this, whatever the line range asks for. */
const MAX_FILE_BYTES = 40_000;
/** One call may not return more than this across all files. */
const MAX_CALL_BYTES = 100_000;
const MAX_READ_FILES = 16;
const GLOB_LIMIT = 100;
const GLOB_SCAN_LIMIT = 4000;
const GREP_LIMIT = 100;
const GREP_MAX_LIMIT = 500;
const GREP_SCAN_LIMIT = 6000;
const MAX_LINE_CHARS = 300;
const sessionOf = (agent) => agent?.session?.id ?? agent?.id ?? 'default';
/** One canonical observation key across junctions, symlinks and Windows casing. */
const observationKey = (abs) => (process.platform === 'win32' ? abs.toLowerCase() : abs);
const ENCODING_LABEL = Object.freeze({
    'utf8-bom': 'UTF-8 BOM', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE',
});
/** Errno codes worth translating: the model needs a next move, not a syscall name. */
const ERRNO = Object.freeze({
    ENOENT: { code: 'NOT_FOUND', fix: 'Check the path; relative paths resolve against the session cwd.' },
    ENOTDIR: { code: 'NOT_FOUND', fix: 'Check the path; a parent of it is not a directory.' },
    EACCES: { code: 'DENIED', fix: 'The deployment forbids this path; ask the operator.' },
    EPERM: { code: 'DENIED', fix: 'The deployment forbids this path; ask the operator.' },
    EISDIR: { code: 'IS_DIRECTORY', fix: 'Use ops_glob or ops_grep to read a directory.' },
    ENOSPC: { code: 'NO_SPACE', fix: 'Free space before retrying; the write did not complete.' },
});
function asError(error) {
    if (error instanceof Error) {
        const tagged = error.code;
        const raw = typeof tagged === 'string' ? tagged : String(error.code ?? 'ERROR');
        const known = ERRNO[raw];
        const code = known?.code ?? (raw === 'ERROR' ? 'ERROR' : raw);
        const fix = error.fix ?? known?.fix;
        const base = { code, message: error.message };
        if (typeof fix === 'string' && fix !== '')
            base.fix = fix;
        return base;
    }
    return { code: 'ERROR', message: String(error) };
}
/** Replace an absolute path inside an error message with the display form. */
function relabel(error, abs, shown) {
    if (!(error instanceof Error))
        return error;
    if (!error.message.includes(abs))
        return error;
    const next = new Error(error.message.split(abs).join(shown));
    const tagged = error;
    next.code = tagged.code;
    const fix = error.fix;
    if (fix !== undefined)
        next.fix = fix.split(abs).join(shown);
    return next;
}
function clamp(value, low, high, fallback) {
    const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return Math.min(high, Math.max(low, number));
}
const choose = (value, allowed, fallback) => (typeof value === 'string' && allowed.includes(value) ? value : fallback);
/** Strip one trailing CR so a CRLF file does not display a control character per line. */
const display = (line) => (line.endsWith('\r') ? line.slice(0, -1) : line);
/** Name the keys a call carried that no argument claimed, so a typo is visible. */
const ignoredTail = (ignored) => ignored.length === 0 ? '' : ` (ignored ${ignored.map(key => `"${key}"`).join(', ')})`;
/** Unknown fields that did not stop a successful call still changed its meaning; say so. */
const ignoredNotes = (ignored) => ignored.length === 0 ? [] : [`ignored unknown argument${ignored.length === 1 ? '' : 's'}: ${ignored.map(key => `"${key}"`).join(', ')}`];
/** The renderer already prefixes the tool name; the message stays tool-agnostic. */
function argumentError(_tool, message, fix, ignored) {
    return { status: 'error', error: { code: 'INVALID_ARGUMENT', message: `${message}${ignoredTail(ignored)}`, fix } };
}
function readTool(env) {
    const name = publicName('read');
    return {
        name,
        description: DESCRIPTIONS.read,
        parameters: PARAMETERS.read,
        output: { schema: OUTPUT_SCHEMA.read, render: (_args, value) => render('read', value) },
        isConcurrencySafe: () => true,
        async execute(raw, exec) {
            const { args, notes, ignored } = normalize('read', raw);
            const requested = Array.isArray(args.files) ? args.files : [];
            if (requested.length === 0) {
                return argumentError('read', 'files is required', 'e.g. {"files":[{"file_path":"src/a.ts"}]}', ignored);
            }
            notes.push(...ignoredNotes(ignored));
            const root = sessionRoot(exec.agent);
            const session = sessionOf(exec.agent);
            const files = [];
            let spent = 0;
            for (const [index, entry] of requested.entries()) {
                if (index >= MAX_READ_FILES) {
                    notes.push(`read ${files.length} of ${requested.length} files; call again for the rest`);
                    break;
                }
                const rawEntry = (entry ?? {});
                const wanted = typeof rawEntry.file_path === 'string' ? rawEntry.file_path : '';
                if (wanted === '') {
                    files.push({ file_path: '(missing file_path)', error: { code: 'INVALID_ARGUMENT', message: 'file_path is required for every entry' } });
                    continue;
                }
                try {
                    const abs = resolveIn(root, wanted);
                    await assertReadable(root, abs);
                    const file = await readTextFile(abs);
                    const lines = splitLines(file.text);
                    const lineCount = lines.length;
                    const shown = displayPath(root, abs);
                    const observation = observationKey(await canonicalTarget(abs));
                    if (lineCount === 0) {
                        files.push({ file_path: shown, bytes: file.bytes, lineCount: 0, offset: 1, lines: [] });
                        continue;
                    }
                    const askedOffset = typeof rawEntry.offset === 'number' && Number.isFinite(rawEntry.offset) ? Math.trunc(rawEntry.offset) : undefined;
                    const offset = clamp(rawEntry.offset, 1, lineCount, 1);
                    if (askedOffset !== undefined && askedOffset < 1)
                        notes.push(`${shown}: offset ${askedOffset} clamped to 1`);
                    if (typeof rawEntry.offset === 'number' && rawEntry.offset > lineCount) {
                        files.push({ file_path: shown, error: { code: 'OUT_OF_RANGE', message: `offset ${Math.trunc(rawEntry.offset)} is past the last line (${lineCount} lines)`, fix: `Use offset 1-${lineCount}.` } });
                        continue;
                    }
                    const askedLimit = typeof rawEntry.limit === 'number' && Number.isFinite(rawEntry.limit) ? Math.trunc(rawEntry.limit) : undefined;
                    const limit = clamp(rawEntry.limit, 1, MAX_READ_LINES, DEFAULT_READ_LINES);
                    if (askedLimit !== undefined && askedLimit < 1)
                        notes.push(`${shown}: limit ${askedLimit} clamped to 1`);
                    else if (askedLimit !== undefined && askedLimit > MAX_READ_LINES)
                        notes.push(`${shown}: limit ${askedLimit} clamped to ${MAX_READ_LINES}`);
                    const requestedEnd = Math.min(lineCount, offset + limit - 1);
                    // A single line larger than the whole-file budget cannot be bounded by
                    // line range, and returning it would bypass MAX_FILE_BYTES entirely.
                    // Refuse it with a concrete next move instead of silently clipping.
                    const firstLineBytes = Buffer.byteLength(lines[offset - 1] ?? '', 'utf8') + 1;
                    if (firstLineBytes > MAX_FILE_BYTES) {
                        files.push({
                            file_path: shown,
                            error: {
                                code: 'LINE_TOO_LONG',
                                message: `line ${offset} is ${firstLineBytes} bytes; one line exceeds the ${MAX_FILE_BYTES}-byte read budget`,
                                fix: 'Read a later offset with shorter lines, or use ops_grep to locate a substring.',
                            },
                        });
                        continue;
                    }
                    // Bound the response by bytes, not just lines: one long line can cost
                    // more than a thousand short ones, and the cap is about the context
                    // window, which counts bytes-like tokens.
                    let end = offset - 1;
                    let bytes = 0;
                    while (end < requestedEnd) {
                        const size = Buffer.byteLength(lines[end] ?? '', 'utf8') + 1;
                        if (bytes + size > MAX_FILE_BYTES)
                            break;
                        bytes += size;
                        end += 1;
                    }
                    if (end < offset)
                        end = offset;
                    const fresh = rawEntry.fresh === true;
                    const pointer = fresh ? undefined : env.observations.covered(session, observation, file.revision, offset, end);
                    if (pointer !== undefined) {
                        files.push({ file_path: shown, bytes: file.bytes, lineCount, offset, end, lines: [], unchangedAt: pointer });
                        continue;
                    }
                    // Count the whole response, not just complete files: three 39,999-byte
                    // files used to slip past a 100,000-byte call budget.
                    if (spent + bytes > MAX_CALL_BYTES) {
                        notes.push(`read ${files.length} of ${requested.length} files; call again for the rest`);
                        break;
                    }
                    env.observations.record(session, observation, file.revision, lineCount, file.bytes, offset, end, exec.callId ?? '');
                    spent += bytes;
                    files.push({
                        file_path: shown, bytes: file.bytes, lineCount,
                        offset, end, lines: lines.slice(offset - 1, end).map(display), truncated: end < lineCount,
                    });
                }
                catch (error) {
                    files.push({ file_path: wanted, error: asError(relabel(error, resolveIn(root, wanted), wanted)) });
                }
            }
            return { status: 'ok', files, ...(notes.length > 0 ? { notes } : {}) };
        },
    };
}
function writeTool(env) {
    const name = publicName('write');
    return {
        name,
        description: DESCRIPTIONS.write,
        parameters: PARAMETERS.write,
        output: { schema: OUTPUT_SCHEMA.write, render: (_args, value) => render('write', value) },
        async execute(raw, exec) {
            const { args, ignored } = normalize('write', raw);
            const notes = ignoredNotes(ignored);
            const requested = typeof args.file_path === 'string' ? args.file_path : '';
            if (requested === '')
                return argumentError('write', 'file_path is required', 'e.g. {"file_path":"src/a.ts","content":"…"}', ignored);
            // An empty string is a legitimate content; a missing one is not. Silently
            // writing "" for a typo would truncate a file to nothing.
            const content = typeof args.content === 'string' ? args.content : undefined;
            if (content === undefined)
                return argumentError('write', 'content is required', 'Pass the full file text; to delete text use ops_edit.', ignored);
            if (env.sandboxMode(exec.agent) === 'read-only') {
                return { status: 'error', file_path: requested, error: { code: 'READ_ONLY', message: 'this session is read-only', fix: 'Ask the operator to change the session mode; retrying will not help.' } };
            }
            const root = sessionRoot(exec.agent);
            const session = sessionOf(exec.agent);
            const abs = resolveIn(root, requested);
            const roots = env.writeRoots(exec.agent);
            let canonical = abs;
            try {
                canonical = await assertWritable(root, abs, roots);
                const observation = observationKey(canonical);
                let before = null;
                let exists = true;
                let current;
                try {
                    const previous = await readTextFile(canonical);
                    before = splitLines(previous.text).length;
                    current = previous;
                }
                catch (error) {
                    const code = error.code;
                    if (code === 'ENOENT')
                        exists = false;
                    // A binary or oversized target is still a legitimate overwrite: the
                    // write replaces its bytes. There is no text revision to compare, so
                    // the staleness check is skipped rather than the write being refused.
                    else if (code !== 'BINARY' && code !== 'TOO_LARGE' && code !== 'ENCODING')
                        throw relabel(error, canonical, requested);
                }
                if (current !== undefined) {
                    const observed = env.observations.get(session, observation);
                    if (observed !== undefined && observed.revision !== current.revision) {
                        return { status: 'error', file_path: requested, error: { code: 'STALE', message: 'the file changed since this session read it', fix: 'Read it again, then repeat the write with the current content.' } };
                    }
                }
                const written = await writeTextFile(canonical, content);
                const after = splitLines(content).length;
                env.observations.record(session, observation, written.revision, after, written.bytes, 1, Math.max(1, after), exec.callId ?? '');
                return {
                    status: 'ok', file_path: displayPath(root, abs), created: !exists, linesBefore: before, linesAfter: after,
                    ...(notes.length > 0 ? { notes } : {}),
                };
            }
            catch (error) {
                return { status: 'error', file_path: requested, error: asError(relabel(relabel(error, canonical, requested), abs, requested)) };
            }
        },
    };
}
function editTool(env) {
    const name = publicName('edit');
    return {
        name,
        description: DESCRIPTIONS.edit,
        parameters: PARAMETERS.edit,
        output: { schema: OUTPUT_SCHEMA.edit, render: (_args, value) => render('edit', value) },
        async execute(raw, exec) {
            const { args, ignored } = normalize('edit', raw);
            const notes = ignoredNotes(ignored);
            const requested = typeof args.file_path === 'string' ? args.file_path : '';
            if (requested === '')
                return argumentError('edit', 'file_path is required', 'e.g. {"file_path":"src/a.ts","old_string":"a","new_string":"b"}', ignored);
            const oldString = typeof args.old_string === 'string' ? args.old_string : undefined;
            if (oldString === undefined)
                return argumentError('edit', 'old_string is required', 'Copy the exact source text to replace, including indentation.', ignored);
            if (oldString === '')
                return argumentError('edit', 'old_string must not be empty', 'Copy the exact source text to replace, including indentation.', ignored);
            const newString = typeof args.new_string === 'string' ? args.new_string : undefined;
            if (newString === undefined)
                return argumentError('edit', 'new_string is required', 'Pass new_string:"" to delete the matched text.', ignored);
            if (env.sandboxMode(exec.agent) === 'read-only') {
                return { status: 'error', file_path: requested, error: { code: 'READ_ONLY', message: 'this session is read-only', fix: 'Ask the operator to change the session mode; retrying will not help.' } };
            }
            const root = sessionRoot(exec.agent);
            const session = sessionOf(exec.agent);
            const abs = resolveIn(root, requested);
            const roots = env.writeRoots(exec.agent);
            let canonical = abs;
            try {
                canonical = await assertWritable(root, abs, roots);
                const observation = observationKey(canonical);
                const file = await readTextFile(canonical).catch((error) => {
                    if (error.code === 'ENOENT')
                        throw tagged('NOT_FOUND', `"${requested}" does not exist`, 'Use ops_glob to find the file, or ops_write to create it.');
                    throw relabel(error, canonical, requested);
                });
                const observed = env.observations.get(session, observation);
                if (observed !== undefined && observed.revision !== file.revision) {
                    return { status: 'error', file_path: displayPath(root, abs), error: { code: 'STALE', message: 'the file changed since this session read it', fix: 'Read it again, then repeat the edit with the current text.' } };
                }
                // Read output strips the CR from CRLF lines. If the model copied a
                // multi-line passage from it, the exact old_string uses LF and would
                // fail against a CRLF file. Exact bytes always win; only when there is
                // no exact occurrence do we adapt line endings, and we announce it.
                let matchedOld = oldString;
                let matchedAfterEolAdaptation = false;
                let occurrences = countOccurrences(file.text, oldString);
                if (occurrences === 0 && file.eol !== undefined) {
                    const adapted = adoptEol(oldString, file.eol);
                    if (adapted !== oldString) {
                        const adaptedOccurrences = countOccurrences(file.text, adapted);
                        if (adaptedOccurrences > 0) {
                            matchedOld = adapted;
                            matchedAfterEolAdaptation = true;
                            occurrences = adaptedOccurrences;
                        }
                    }
                }
                if (occurrences === 0) {
                    return { status: 'error', file_path: displayPath(root, abs), error: { code: 'NO_MATCH', message: 'old_string does not occur in the file', fix: 'Read the file and copy the exact source text, including indentation.' } };
                }
                if (occurrences > 1 && args.replace_all !== true) {
                    return { status: 'error', file_path: displayPath(root, abs), error: { code: 'AMBIGUOUS', message: `old_string occurs ${occurrences} times`, fix: 'Add surrounding text so it is unique, or set replace_all to true.' } };
                }
                // Literal means literal: `String.replace` with a string pattern still
                // interprets `$&`, `$$`, `$'` and `` $` `` in the replacement, which would
                // silently corrupt any edit whose new text contains a dollar sign (shell
                // scripts, regexes, template literals). Splice instead.
                let replacement = newString;
                let replacementAfterEolAdaptation = false;
                if (file.eol !== undefined && newString.includes('\n')) {
                    const adapted = adoptEol(newString, file.eol);
                    if (adapted !== newString) {
                        replacement = adapted;
                        replacementAfterEolAdaptation = true;
                    }
                }
                const next = args.replace_all === true ? file.text.split(matchedOld).join(replacement) : spliceFirst(file.text, matchedOld, replacement);
                const written = await writeTextFile(canonical, next, file.encoding);
                const after = splitLines(next).length;
                const eolName = file.eol === '\r\n' ? 'CRLF' : 'LF';
                if (matchedAfterEolAdaptation)
                    notes.push(`line endings: old_string matched after conversion to ${eolName}`);
                if (replacementAfterEolAdaptation)
                    notes.push(`line endings: new_string written as ${eolName}`);
                if (file.encoding !== 'utf8')
                    notes.push(`kept ${ENCODING_LABEL[file.encoding] ?? file.encoding}`);
                // The edit moved text; old line ranges no longer describe the new file.
                // Keep the revision for staleness, but claim no lines as observed.
                env.observations.recordRevision(session, observation, written.revision, after, written.bytes, exec.callId ?? '');
                return {
                    status: 'ok', file_path: displayPath(root, abs),
                    replacements: args.replace_all === true ? occurrences : 1,
                    linesBefore: splitLines(file.text).length, linesAfter: after,
                    ...(notes.length > 0 ? { notes } : {}),
                };
            }
            catch (error) {
                return { status: 'error', file_path: requested, error: asError(relabel(relabel(error, canonical, requested), abs, requested)) };
            }
        },
    };
}
function countOccurrences(haystack, needle) {
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
        count += 1;
        index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
}
/** Replace exactly one occurrence without giving the replacement string any special meaning. */
function spliceFirst(text, needle, replacement) {
    const at = text.indexOf(needle);
    return at === -1 ? text : text.slice(0, at) + replacement + text.slice(at + needle.length);
}
function globTool(env) {
    const name = publicName('glob');
    return {
        name,
        description: DESCRIPTIONS.glob,
        parameters: PARAMETERS.glob,
        output: { schema: OUTPUT_SCHEMA.glob, render: (_args, value) => render('glob', value) },
        isConcurrencySafe: () => true,
        async execute(raw, exec) {
            const { args, ignored } = normalize('glob', raw);
            const notes = ignoredNotes(ignored);
            const patterns = (Array.isArray(args.pattern) ? args.pattern : typeof args.pattern === 'string' ? [args.pattern] : [])
                .filter((pattern) => typeof pattern === 'string' && pattern !== '');
            if (patterns.length === 0)
                return argumentError('glob', 'pattern is required', 'e.g. {"pattern":"**/*.ts"}', ignored);
            const root = sessionRoot(exec.agent);
            const base = typeof args.path === 'string' && args.path !== '' ? resolveIn(root, args.path) : root;
            try {
                const regexes = patterns.map(globToRegExp);
                await assertReadable(root, base);
                const info = await stat(base);
                // A path that is a file is an answer, not a filter: returning it costs
                // nothing and turns "glob the file I just named" into a result.
                if (info.isFile()) {
                    return { status: 'ok', paths: [displayPath(root, base)], ...(notes.length > 0 ? { notes } : {}) };
                }
                const walked = await walkFiles(base, GLOB_SCAN_LIMIT);
                const matched = walked.files.filter(file => regexes.some(regex => matchesGlob(base, file, regex)));
                const stated = await Promise.all(matched.slice(0, 400).map(async (file) => {
                    try {
                        const info = await stat(file);
                        return { file, at: info.mtimeMs };
                    }
                    catch {
                        return { file, at: 0 };
                    }
                }));
                stated.sort((a, b) => b.at - a.at);
                const paths = stated.slice(0, GLOB_LIMIT).map(entry => displayPath(root, entry.file));
                const more = matched.length - paths.length;
                return {
                    status: 'ok', paths, ...(more > 0 ? { more } : {}),
                    ...(walked.truncated ? { scanTruncated: true, scanLimit: GLOB_SCAN_LIMIT } : {}),
                    ...(notes.length > 0 ? { notes } : {}),
                };
            }
            catch (error) {
                return { status: 'error', error: asError(relabel(error, base, displayPath(root, base))) };
            }
        },
    };
}
function grepTool(env) {
    const name = publicName('grep');
    return {
        name,
        description: DESCRIPTIONS.grep,
        parameters: PARAMETERS.grep,
        output: { schema: OUTPUT_SCHEMA.grep, render: (_args, value) => render('grep', value) },
        isConcurrencySafe: () => true,
        async execute(raw, exec) {
            const { args, ignored } = normalize('grep', raw);
            const notes = ignoredNotes(ignored);
            const pattern = typeof args.pattern === 'string' ? args.pattern : '';
            if (pattern === '')
                return argumentError('grep', 'pattern is required', 'e.g. {"pattern":"TODO|FIXME"}', ignored);
            let regex;
            try {
                regex = new RegExp(pattern, args.ignore_case === true ? 'i' : '');
            }
            catch (error) {
                return { status: 'error', error: { code: 'INVALID_PATTERN', message: asError(error).message, fix: 'This is a JavaScript regular expression, not ripgrep syntax.' } };
            }
            const mode = choose(args.output_mode, ['content', 'files', 'count'], 'content');
            const headLimit = clamp(args.head_limit, 1, GREP_MAX_LIMIT, GREP_LIMIT);
            const root = sessionRoot(exec.agent);
            const base = typeof args.path === 'string' && args.path !== '' ? resolveIn(root, args.path) : root;
            const includes = (Array.isArray(args.include) ? args.include : typeof args.include === 'string' && args.include !== '' ? [args.include] : [])
                .filter((include) => typeof include === 'string' && include !== '')
                .map(globToRegExp);
            try {
                let candidates;
                let scanTruncated = false;
                await assertReadable(root, base);
                const info = await stat(base);
                if (info.isFile())
                    candidates = [base];
                else {
                    const walked = await walkFiles(base, GREP_SCAN_LIMIT);
                    scanTruncated = walked.truncated;
                    candidates = includes.length === 0 ? walked.files : walked.files.filter(file => includes.some(regex => matchesGlob(base, file, regex)));
                }
                const matches = [];
                const paths = [];
                const counts = [];
                let total = 0;
                let matchedFiles = 0;
                let nonUtf8 = 0;
                for (const file of candidates) {
                    let text;
                    try {
                        // Read stays strict; search tolerates legacy encodings the same way
                        // 2.2 did (ASCII matches still work), and the note below says so.
                        const buffer = await readTextFile(file, MAX_SEARCH_BYTES, true);
                        text = buffer.text;
                        if (buffer.invalidUtf8)
                            nonUtf8 += 1;
                    }
                    catch {
                        continue;
                    }
                    const lines = splitLines(text);
                    const shown = displayPath(root, file);
                    let fileMatches = 0;
                    for (let index = 0; index < lines.length; index += 1) {
                        const line = display(lines[index]);
                        if (!regex.test(line))
                            continue;
                        fileMatches += 1;
                        if (mode === 'content' && matches.length < headLimit) {
                            matches.push({ file_path: shown, line: index + 1, text: display(line).slice(0, MAX_LINE_CHARS) });
                        }
                    }
                    if (fileMatches === 0)
                        continue;
                    matchedFiles += 1;
                    total += fileMatches;
                    if (mode === 'files' && paths.length < headLimit)
                        paths.push(shown);
                    if (mode === 'count' && counts.length < headLimit)
                        counts.push({ file_path: shown, count: fileMatches });
                }
                if (nonUtf8 > 0) {
                    notes.push(`${nonUtf8} non-UTF-8 file${nonUtf8 === 1 ? '' : 's'} searched with replacement characters; non-ASCII patterns may not match`);
                }
                const shown = mode === 'content' ? matches.length : mode === 'files' ? paths.length : counts.length;
                const hidden = mode === 'content'
                    ? total - shown
                    : matchedFiles - shown;
                return {
                    status: 'ok', output_mode: mode, scanned: candidates.length, total, files: matchedFiles, shown,
                    matches, paths, counts,
                    truncated: hidden > 0 || scanTruncated,
                    ...(scanTruncated ? { scanTruncated: true, scanLimit: GREP_SCAN_LIMIT } : {}),
                    ...(notes.length > 0 ? { notes } : {}),
                };
            }
            catch (error) {
                return { status: 'error', error: asError(relabel(error, base, displayPath(root, base))) };
            }
        },
    };
}
const BUILDERS = Object.freeze({
    read: readTool, write: writeTool, edit: editTool, glob: globTool, grep: grepTool,
});
/** All five definitions, in the published order. */
export function buildDefinitions(env) {
    return TOOL_NAMES.map(key => BUILDERS[key](env));
}
