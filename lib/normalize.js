const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Field names that are never a path, so the lone-key heuristic cannot misfire on them. */
const NOT_A_PATH = new Set([
    'content', 'text', 'contents', 'data', 'body',
    'old_string', 'new_string', 'oldText', 'newText', 'old_text', 'new_text',
    'pattern', 'patterns', 'include', 'glob', 'globs', 'filter',
    'output_mode', 'mode', 'output', 'head_limit', 'limit', 'offset',
    'fresh', 'replace_all', 'replaceAll', 'ignore_case',
]);
const PATH_KEYS = ['file_path', 'filePath', 'path', 'file', 'filename', 'target'];
const OFFSET_KEYS = ['offset', 'start', 'start_line', 'startLine', 'from'];
const LIMIT_KEYS = ['limit', 'lines', 'count', 'max_lines', 'maxLines'];
const END_KEYS = ['end_line', 'endLine', 'to'];
const FRESH_KEYS = ['fresh', 'force', 'refresh', 'reload'];
/** Return the first present key among `names`, and the key it came from. Empty strings count as present. */
function pick(args, names) {
    for (const key of names) {
        const value = args[key];
        if (value !== undefined && value !== null)
            return { value, key };
    }
    return undefined;
}
/** Booleans arrive as booleans, but also as `"true"`, `1` and `"yes"`. */
const truthy = (value) => value === true || value === 1 || value === 'true' || value === 'yes' || value === '1';
const text = (value) => (typeof value === 'string' ? value : undefined);
const number = (value) => {
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : undefined;
    if (typeof value !== 'string' || value.trim() === '')
        return undefined;
    // Models occasionally emit an integer as a JSON string. It is an unambiguous
    // spelling of the same value; rejecting it would cost a whole request.
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
};
/** Whether a value could plausibly be a path the model meant to pass. */
function looksLikePath(value) {
    if (value.length === 0 || value.length > 260)
        return false;
    if (/[\n\r\t]/.test(value))
        return false;
    return value.includes('/') || value.includes('\\') || value.includes('.');
}
/**
 * If the call has exactly one unrecognised string value that looks like a path,
 * the model almost certainly typed the path under a key we do not know (a typo,
 * or a field from another harness). Taking it is a repair; a note says so.
 */
function lonePath(args, consumed) {
    const candidates = [];
    for (const [key, value] of Object.entries(args)) {
        if (consumed.has(key) || NOT_A_PATH.has(key))
            continue;
        if (typeof value === 'string' && looksLikePath(value))
            candidates.push({ key, value });
    }
    return candidates.length === 1 ? candidates[0] : undefined;
}
function start(raw) {
    return { args: object(raw) ? { ...raw } : {}, consumed: new Set(), notes: [] };
}
function take(tracked, names) {
    const found = pick(tracked.args, names);
    if (found === undefined)
        return undefined;
    tracked.consumed.add(found.key);
    return found.value;
}
function oneEntry(tracked, value) {
    if (typeof value === 'string')
        return { file_path: value };
    if (!object(value))
        return {};
    const entry = {};
    const path = pick(value, PATH_KEYS);
    if (path !== undefined && typeof path.value === 'string')
        entry.file_path = path.value;
    const offset = pick(value, OFFSET_KEYS);
    if (offset !== undefined && number(offset.value) !== undefined)
        entry.offset = number(offset.value);
    const limit = pick(value, LIMIT_KEYS);
    if (limit !== undefined && number(limit.value) !== undefined)
        entry.limit = number(limit.value);
    const end = pick(value, END_KEYS);
    if (entry.limit === undefined && end !== undefined && number(end.value) !== undefined) {
        const from = number(entry.offset) ?? 1;
        entry.limit = Math.max(1, number(end.value) - from + 1);
    }
    const fresh = pick(value, FRESH_KEYS);
    if (fresh !== undefined)
        entry.fresh = truthy(fresh.value);
    return entry;
}
function read(tracked) {
    const filesValue = tracked.args.files;
    if (Array.isArray(filesValue)) {
        tracked.consumed.add('files');
        const entries = filesValue.map(item => oneEntry(tracked, item));
        // Keep invalid entries in the batch. They become one INVALID_ARGUMENT row
        // each, instead of being silently filtered out before the executor sees them.
        if (entries.length > 0) {
            tracked.args.files = entries;
            return;
        }
    }
    else if (typeof filesValue === 'string') {
        tracked.consumed.add('files');
        if (filesValue !== '') {
            const entry = { file_path: filesValue };
            addRange(tracked, entry);
            tracked.args.files = [entry];
            return;
        }
    }
    const single = pick(tracked.args, PATH_KEYS);
    if (single !== undefined && typeof single.value === 'string' && single.value !== '') {
        tracked.consumed.add(single.key);
        const entry = { file_path: single.value };
        addRange(tracked, entry);
        tracked.args.files = [entry];
        return;
    }
    const recovered = lonePath(tracked.args, tracked.consumed);
    if (recovered !== undefined) {
        tracked.consumed.add(recovered.key);
        tracked.args.files = [{ file_path: recovered.value }];
        tracked.notes.push(`read "${recovered.key}" as file_path`);
        return;
    }
    tracked.args.files = [];
}
/** Apply the scalar read fields at the top level (used by path / files-string shapes). */
function addRange(tracked, entry) {
    const offset = pick(tracked.args, OFFSET_KEYS);
    if (offset !== undefined) {
        tracked.consumed.add(offset.key);
        entry.offset = number(offset.value);
    }
    const limit = pick(tracked.args, LIMIT_KEYS);
    if (limit !== undefined) {
        tracked.consumed.add(limit.key);
        entry.limit = number(limit.value);
    }
    const end = pick(tracked.args, END_KEYS);
    if (limit === undefined && end !== undefined && number(end.value) !== undefined) {
        tracked.consumed.add(end.key);
        entry.limit = Math.max(1, number(end.value) - (number(entry.offset) ?? 1) + 1);
    }
    const fresh = pick(tracked.args, FRESH_KEYS);
    if (fresh !== undefined) {
        tracked.consumed.add(fresh.key);
        entry.fresh = truthy(fresh.value);
    }
}
function write(tracked) {
    const path = take(tracked, PATH_KEYS);
    if (typeof path === 'string')
        tracked.args.file_path = path;
    const content = take(tracked, ['content', 'text', 'contents', 'data', 'body']);
    if (typeof content === 'string')
        tracked.args.content = content;
}
function edit(tracked) {
    const path = take(tracked, PATH_KEYS);
    if (typeof path === 'string')
        tracked.args.file_path = path;
    const oldString = take(tracked, ['old_string', 'oldText', 'old_text', 'oldString', 'search', 'old']);
    if (typeof oldString === 'string')
        tracked.args.old_string = oldString;
    const newString = take(tracked, ['new_string', 'newText', 'new_text', 'newString', 'replacement', 'replace', 'new']);
    if (typeof newString === 'string')
        tracked.args.new_string = newString;
    const replaceAll = take(tracked, ['replace_all', 'replaceAll', 'all']);
    if (replaceAll !== undefined)
        tracked.args.replace_all = truthy(replaceAll);
}
function glob(tracked) {
    const patterns = take(tracked, ['pattern', 'patterns', 'glob', 'include', 'match']);
    if (typeof patterns === 'string')
        tracked.args.pattern = patterns;
    else if (Array.isArray(patterns))
        tracked.args.pattern = patterns.filter((item) => typeof item === 'string');
    const path = take(tracked, ['path', 'dir', 'directory', 'cwd', 'root', 'base', 'search_path']);
    if (typeof path === 'string')
        tracked.args.path = path;
}
function grep(tracked) {
    const pattern = take(tracked, ['pattern', 'patterns', 'regex', 'regexp', 'query', 'search']);
    if (typeof pattern === 'string')
        tracked.args.pattern = pattern;
    else if (Array.isArray(pattern)) {
        const parts = pattern.filter((item) => typeof item === 'string');
        tracked.args.pattern = parts.length === 1 ? parts[0] : parts.map(part => `(?:${part})`).join('|');
    }
    const path = take(tracked, ['path', 'dir', 'directory', 'cwd', 'root', 'base', 'search_path']);
    if (typeof path === 'string')
        tracked.args.path = path;
    const include = take(tracked, ['include', 'glob', 'globs', 'filter', 'file_pattern', 'filePattern']);
    if (typeof include === 'string')
        tracked.args.include = include;
    else if (Array.isArray(include))
        tracked.args.include = include.filter((item) => typeof item === 'string');
    const mode = take(tracked, ['output_mode', 'mode', 'output', 'shape']);
    if (typeof mode === 'string')
        tracked.args.output_mode = canonicalMode(mode);
    const head = take(tracked, ['head_limit', 'headLimit', 'limit', 'max_results', 'maxResults', 'head', 'max_count']);
    if (number(head) !== undefined)
        tracked.args.head_limit = number(head);
    const ignoreCase = take(tracked, ['ignore_case', 'ignoreCase', 'case_insensitive', 'i']);
    if (ignoreCase !== undefined)
        tracked.args.ignore_case = truthy(ignoreCase);
}
const MODES = Object.freeze({
    content: 'content', lines: 'content', matches: 'content', text: 'content',
    files: 'files', file: 'files', paths: 'files', files_with_matches: 'files',
    count: 'count', counts: 'count', summary: 'count',
});
function canonicalMode(value) {
    return MODES[value.toLowerCase()] ?? value;
}
const NORMALIZERS = Object.freeze({
    read, write, edit, glob, grep,
});
/**
 * Normalise one raw argument object for `tool`.
 *
 * @param tool - the public tool key.
 * @param raw - the arguments exactly as the model emitted them.
 * @returns canonical arguments, semantic notes, and the keys nothing claimed.
 */
export function normalize(tool, raw) {
    const tracked = start(raw);
    NORMALIZERS[tool](tracked);
    const args = tracked.args;
    const ignored = Object.keys(args).filter(key => !tracked.consumed.has(key) && !isCanonical(tool, key));
    return { args, notes: tracked.notes, ignored };
}
const CANONICAL = Object.freeze({
    read: ['files'],
    write: ['file_path', 'content'],
    edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
    glob: ['pattern', 'path'],
    grep: ['pattern', 'path', 'include', 'output_mode', 'head_limit'],
});
function isCanonical(tool, key) {
    return CANONICAL[tool].includes(key);
}
