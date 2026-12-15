/**
 * Host half: publish five tools and nothing else.
 *
 * What is deliberately absent, compared with the 0.5.x bundle:
 *  - no system-prompt section (zero prose; the wire is the documentation),
 *  - no per-agent publication machinery (the tools are process-wide; only
 *    authority and observation state are per session),
 *  - no prompt-assembly hook, and no path that can fail an assembly,
 *  - no component matrix: one row, one config object, one key.
 *
 * `hideOfficial` is the one behavioural switch kept. It is deny-only and
 * best-effort: if the host cannot scope a restriction, both surfaces stay
 * visible, which costs tokens but never breaks a session. The 0.5.x
 * `hide-official` row verified readiness by re-projecting every schema on every
 * tool change and could *throw during prompt assembly*; that is a token
 * optimisation whose blast radius is larger than the tokens it saves.
 *
 * Hiding has one real cost: a model that reaches for `read` out of habit gets
 * `unknown tool "read"`, which is a whole round trip spent on a naming fact.
 * The hook below buys that back at zero wire cost — it is paid only on the
 * stray call, and it names the replacement instead of merely denying the name.
 * @module dsh-ops-surface
 */
import type { Agent, Context, SandboxPolicy, ToolDefinition, ToolsService } from './host.js'
import { Observations } from './observe.js'
import { buildDefinitions } from './tools.js'

export const name = 'dsh-ops-surface'

/** The host tools this surface supersedes, denied only when `hideOfficial` allows it. */
export const OFFICIAL_FILE_TOOLS: readonly string[] = Object.freeze(['read', 'write', 'edit', 'glob', 'grep'])

/** What to call instead, for a model that asked for a superseded name. */
const REPLACEMENTS: Readonly<Record<string, string>> = Object.freeze({
  read: 'call ops_read({"files":[{"file_path":"…"}]})',
  write: 'call ops_write({"file_path":"…","content":"…"})',
  edit: 'call ops_edit({"file_path":"…","old_string":"…","new_string":"…"})',
  glob: 'call ops_glob({"pattern":"…"})',
  grep: 'call ops_grep({"pattern":"…"})',
})

/** One key, about the deployment, none about the model's behaviour. */
export interface Config {
  /** Deny the superseded host file tools per agent scope. Default true. */
  hideOfficial?: boolean
}

export function apply(ctx: Context, raw?: unknown): void {
  const config = (raw ?? {}) as Config
  const observations = new Observations()
  const hidden = new Set<object>()
  const resolvePolicy = (agent: Agent | undefined) => {
    try {
      const policy = ctx.get?.('sandboxPolicy') as SandboxPolicy | undefined
      return policy?.resolve({ session: agent?.session })
    } catch { return undefined }
  }
  const sandboxMode = (agent: Agent | undefined): string | undefined => resolvePolicy(agent)?.mode
  /**
   * `undefined` keeps the legacy no-policy behavior; an array is the write
   * fence. `danger-full-access` has no fence, `workspace-write` is the
   * workspace root plus explicit grants, `read-only` authorizes nothing.
   */
  const writeRoots = (agent: Agent | undefined): readonly string[] | undefined => {
    const policy = resolvePolicy(agent)
    if (policy === undefined) return undefined
    if (policy.mode === 'danger-full-access') return undefined
    if (policy.mode !== 'workspace-write') return []
    return [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
      .filter((root): root is string => typeof root === 'string' && root !== '')
  }
  const definitions: ToolDefinition[] = buildDefinitions({ observations, sandboxMode, writeRoots })
  const mount = (inner: Context): void => {
    const disposers: (() => void)[] = []
    for (const definition of definitions) {
      try { disposers.push(inner.tools.register(definition)) } catch (error) {
        ctx.logger?.error?.(`dsh-ops-surface: cannot register ${definition.name}: ${String(error)}`)
      }
    }
    // Observation state is per-agent even when denial is disabled; clear it on
    // disposal in both modes so a resumed session id cannot inherit old ranges.
    if (typeof inner.on === 'function') {
      inner.on('agent/disposed', payload => {
        const agent = (payload as { agent?: unknown })?.agent
        if (agent === null || typeof agent !== 'object') return
        const session = (agent as Agent).session?.id
        if (typeof session === 'string') observations.clear(session)
      })
    }
    if (config.hideOfficial !== false) mountDenial(inner, hidden)
    ctx.effect?.(() => () => {
      for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* best effort */ } }
    }, 'dsh-ops-surface tools')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['tools'], mount)
  else mount(ctx)
}

/**
 * Deny the superseded host tools inside each agent scope.
 *
 * Deny-only and liftable, with no readiness proof and no assembly hook: the
 * worst case is that the model sees both surfaces for one scope, which is
 * recoverable, unlike a blocked prompt assembly.
 */
function mountDenial(ctx: Context, hidden: Set<object>): void {
  const lifts = new Map<object, () => void>()
  const hide = (agent: unknown): void => {
    if (agent === null || typeof agent !== 'object' || lifts.has(agent)) return
    const scoped = (agent as { ctx?: { tools?: ToolsService } }).ctx?.tools
    if (typeof scoped?.restrict !== 'function') return
    try { lifts.set(agent, scoped.restrict({ deny: OFFICIAL_FILE_TOOLS })); hidden.add(agent) } catch { /* keep both surfaces */ }
  }
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', payload => { hide((payload as { agent?: unknown })?.agent) })
    ctx.on('agent/disposed', payload => {
      const agent = (payload as { agent?: unknown })?.agent
      if (agent === null || typeof agent !== 'object') return
      const lift = lifts.get(agent)
      lifts.delete(agent)
      hidden.delete(agent)
      try { lift?.() } catch { /* best effort */ }
    })
    // Paid only when a model calls a name this scope denied. The alternative is
    // `unknown tool "read"` and a wasted request spent guessing the prefix.
    ctx.on('tools/pre-execute', (exec: unknown, next: () => unknown) => {
      try {
        const call = exec as { name?: unknown; agent?: unknown }
        // An agent that predates this plugin — a live enable, or a session that
        // was already running — never saw `agent/created`. Scatter the
        // restriction on its first call so the toggle converges without a new
        // session; `hide` is idempotent.
        hide(call.agent)
        const name = typeof call?.name === 'string' ? call.name : ''
        const replacement = REPLACEMENTS[name]
        if (replacement === undefined || !hidden.has(call.agent as object)) return next()
        return { kind: 'deny', reason: `${name} is not available in this session: ${replacement}` }
      } catch { return next() }
    }, { global: true })
    // Live agents that already exist: restrict them now instead of waiting for
    // their next call.
    try {
      const agents = ctx.get?.('agents') as { list?(): unknown[] } | undefined
      for (const agent of agents?.list?.() ?? []) hide(agent)
    } catch { /* the per-call path still converges */ }
  }
  ctx.effect?.(() => () => {
    for (const agent of [...lifts.keys()]) {
      const lift = lifts.get(agent)
      lifts.delete(agent)
      hidden.delete(agent)
      try { lift?.() } catch { /* best effort */ }
    }
  }, 'dsh-ops-surface denial')
}
