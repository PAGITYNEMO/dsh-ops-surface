/**
 * The wire contract: five tools, one argument grammar, no prose that a schema
 * or an error can carry instead.
 *
 * Design rules this file is the single source of truth for:
 *  1. Argument names match the host's built-in file tools (`file_path`,
 *     `offset`, `limit`, `pattern`, `old_string`, `new_string`, `replace_all`,
 *     `include`) so the model's prior training transfers unchanged.
 *  2. Nothing inferable is stated. No description repeats what an error will say
 *     at the moment it matters, and no description restates the output shape:
 *     the first response demonstrates it.
 *  3. A description is one clause of affordance plus, at most, one fact the
 *     model cannot discover by trying (a default value, or that batching is
 *     cheaper than looping).
 *  4. `TOOL_WIRE_BUDGET_TOKENS` is enforced by `test/budget.mjs`. A schema that
 *     grows past it fails the gate, the same way a 1000-line file fails the
 *     repository's size gate.
 * @module dsh-ops-surface/contract
 */
import type { JsonSchemaNode } from './host.js'

/** Public tool names. The `ops_` prefix exists only so a replacement can be scoped. */
export const TOOL_NAMES = Object.freeze(['read', 'write', 'edit', 'glob', 'grep'] as const)
export type ToolKey = (typeof TOOL_NAMES)[number]
export const PREFIX = 'ops_'
export const publicName = (key: ToolKey): string => `${PREFIX}${key}`

/**
 * Hard ceiling for the five schemas together, in cl100k_base tokens.
 *
 * Measured against the surface this replaces: the host's five file tools cost
 * 615 schema tokens plus 124 tokens of system-prompt guidance (measured, see
 * `test/friction.mjs`), and the 0.5.x ops surface costs 2 898. Batching inside
 * `ops_read` is the only structural addition, and it buys back whole round
 * trips, so a surface well under the host's own is the honest target.
 */
export const TOOL_WIRE_BUDGET_TOKENS = 480

const string = (description: string): JsonSchemaNode => ({ type: 'string', description })
const integer = (description: string): JsonSchemaNode => ({ type: 'integer', description })

const FILE_PATH = string('Relative to the session cwd.')

/**
 * `additionalProperties` is deliberately absent everywhere: this plugin
 * normalises arguments itself (`normalize.ts`), so a schema that claimed to
 * close the object would be a promise the runtime does not keep — raw
 * `tools.register()` does not validate. The schema describes the canonical
 * shape; the normaliser is the actual boundary.
 */
export const PARAMETERS: Readonly<Record<ToolKey, JsonSchemaNode>> = Object.freeze({
  read: {
    type: 'object',
    required: ['files'],
    properties: {
      files: {
        type: 'array',
        minItems: 1,
        description: 'Batch: one entry per file.',
        items: {
          type: 'object',
          required: ['file_path'],
          properties: {
            file_path: FILE_PATH,
            offset: integer('1-based.'),
            limit: integer('Lines; default 2000.'),
            fresh: { type: 'boolean', description: 'Re-read even if unchanged.' },
          },
        },
      },
    },
  },
  write: {
    type: 'object',
    required: ['file_path', 'content'],
    properties: {
      file_path: FILE_PATH,
      content: string('Full content.'),
    },
  },
  edit: {
    type: 'object',
    required: ['file_path', 'old_string', 'new_string'],
    properties: {
      file_path: FILE_PATH,
      old_string: string('Unique unless replace_all.'),
      new_string: string('Empty deletes.'),
      replace_all: { type: 'boolean', description: 'Default false.' },
    },
  },
  glob: {
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: string('`**` spans directories; a bare name matches at any depth.'),
      path: string('Default: session cwd.'),
    },
  },
  grep: {
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: string('Per-line JavaScript regexp.'),
      path: string('Default: session cwd.'),
      include: string('Glob filter, e.g. `*.ts`.'),
      output_mode: { type: 'string', enum: ['content', 'files', 'count'], description: 'Default content.' },
      head_limit: integer('Default 100.'),
    },
  },
})

export const DESCRIPTIONS: Readonly<Record<ToolKey, string>> = Object.freeze({
  read: 'Read UTF-8 files by line range, up to 16 files per call.',
  write: 'Create or replace a UTF-8 file.',
  edit: 'Replace literal text in a UTF-8 file.',
  glob: 'Find files by path glob.',
  grep: 'Search file contents by regular expression.',
})

/** The canonical value schema per tool. One shape, declared once. */
const ERROR: JsonSchemaNode = {
  type: 'object',
  properties: { code: { type: 'string' }, message: { type: 'string' }, fix: { type: 'string' } },
  required: ['code', 'message'],
}

export const OUTPUT_SCHEMA: Readonly<Record<ToolKey, JsonSchemaNode>> = Object.freeze({
  read: {
    type: 'object',
    properties: {
      status: { type: 'string' },
      notes: { type: 'array', items: { type: 'string' } },
      files: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            file_path: { type: 'string' }, bytes: { type: 'integer' }, lineCount: { type: 'integer' },
            offset: { type: 'integer' }, lines: { type: 'array', items: { type: 'string' } },
            truncated: { type: 'boolean' }, unchangedAt: { type: 'string' }, error: ERROR,
          },
        },
      },
    },
  },
  write: {
    type: 'object',
    properties: { status: { type: 'string' }, notes: { type: 'array', items: { type: 'string' } }, file_path: { type: 'string' }, created: { type: 'boolean' }, linesBefore: { oneOf: [{ type: 'integer' }, { type: 'null' }] }, linesAfter: { type: 'integer' }, error: ERROR },
  },
  edit: {
    type: 'object',
    properties: { status: { type: 'string' }, notes: { type: 'array', items: { type: 'string' } }, file_path: { type: 'string' }, replacements: { type: 'integer' }, linesBefore: { type: 'integer' }, linesAfter: { type: 'integer' }, error: ERROR },
  },
  glob: {
    type: 'object',
    properties: { status: { type: 'string' }, notes: { type: 'array', items: { type: 'string' } }, paths: { type: 'array', items: { type: 'string' } }, more: { type: 'integer' }, scanTruncated: { type: 'boolean' }, scanLimit: { type: 'integer' }, error: ERROR },
  },
  grep: {
    type: 'object',
    properties: {
      status: { type: 'string' }, notes: { type: 'array', items: { type: 'string' } }, output_mode: { type: 'string' }, scanned: { type: 'integer' }, scanTruncated: { type: 'boolean' }, scanLimit: { type: 'integer' },
      total: { type: 'integer' }, files: { type: 'integer' }, shown: { type: 'integer' },
      matches: { type: 'array', items: { type: 'object' } },
      paths: { type: 'array', items: { type: 'string' } },
      counts: { type: 'array', items: { type: 'object' } },
      error: ERROR,
    },
  },
})
