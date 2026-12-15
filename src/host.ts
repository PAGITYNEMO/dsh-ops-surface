/**
 * The entire host surface this plugin needs, as structural types.
 *
 * Deliberately smaller than the product's own type packages: the plugin is a
 * leaf. If a host does not satisfy this shape, the plugin has no business
 * loading at all, and the compiler says so without importing host values.
 * @module dsh-ops-surface/host
 */

/** A JSON Schema node in the subset the host transmits. */
export interface JsonSchemaNode {
  type?: string
  description?: string
  enum?: readonly string[]
  default?: unknown
  items?: JsonSchemaNode
  properties?: Record<string, JsonSchemaNode>
  required?: readonly string[]
  additionalProperties?: boolean
  oneOf?: readonly JsonSchemaNode[]
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
}

/** One model-facing content block. */
export interface ContentBlock {
  type: string
  text?: string
}

/** Canonical output declaration. */
export interface ToolOutput {
  schema: JsonSchemaNode
  render(args: unknown, value: unknown): ContentBlock[]
}

/** Execution identity handed to one call. */
export interface ToolRunContext {
  signal?: AbortSignal
  agent?: Agent
  callId?: string
}

/** A live agent, narrowed to the facts a file tool needs. */
export interface Agent {
  id?: string
  session?: { id?: string; mode?: string; header?: { cwd?: string } }
  ctx?: unknown
}

/** One registered tool. */
export interface ToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaNode
  output: ToolOutput
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}

/** The scoped tool registry API this plugin uses. */
export interface ToolsService {
  register(definition: ToolDefinition): () => void
  restrict?(options: { deny: readonly string[] }): () => void
}

/** Sandbox authority, present only on hosts that mount it. */
export interface SandboxPolicy {
  resolve(input: { session?: unknown }): {
    mode?: string
    workspaceRoot?: string
    additionalWritableRoots?: readonly string[]
  }
}

/** The Cordis context, narrowed. */
export interface Context {
  tools: ToolsService
  get?(name: string): unknown
  logger?: { debug?(message: string): void; info?(message: string): void; warn?(message: string): void; error?(message: string): void }
  inject?(dependencies: readonly string[], apply: (ctx: Context) => void): unknown
  effect?(callback: () => () => void, label?: string): unknown
  /* Cordis listeners are event-shaped and heterogeneous; each site narrows its own payload. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on?(event: string, listener: (...args: any[]) => any, options?: { global?: boolean; prepend?: boolean }): unknown
}
