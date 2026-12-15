import { Observations } from './observe.js';
import { buildDefinitions } from './tools.js';
export const name = 'dsh-ops-surface';
/** The host tools this surface supersedes, denied only when `hideOfficial` allows it. */
export const OFFICIAL_FILE_TOOLS = Object.freeze(['read', 'write', 'edit', 'glob', 'grep']);
/** What to call instead, for a model that asked for a superseded name. */
const REPLACEMENTS = Object.freeze({
    read: 'call ops_read({"files":[{"file_path":"…"}]})',
    write: 'call ops_write({"file_path":"…","content":"…"})',
    edit: 'call ops_edit({"file_path":"…","old_string":"…","new_string":"…"})',
    glob: 'call ops_glob({"pattern":"…"})',
    grep: 'call ops_grep({"pattern":"…"})',
});
export function apply(ctx, raw) {
    const config = (raw ?? {});
    const observations = new Observations();
    const hidden = new Set();
    const resolvePolicy = (agent) => {
        try {
            const policy = ctx.get?.('sandboxPolicy');
            return policy?.resolve({ session: agent?.session });
        }
        catch {
            return undefined;
        }
    };
    const sandboxMode = (agent) => resolvePolicy(agent)?.mode;
    /**
     * `undefined` keeps the legacy no-policy behavior; an array is the write
     * fence. `danger-full-access` has no fence, `workspace-write` is the
     * workspace root plus explicit grants, `read-only` authorizes nothing.
     */
    const writeRoots = (agent) => {
        const policy = resolvePolicy(agent);
        if (policy === undefined)
            return undefined;
        if (policy.mode === 'danger-full-access')
            return undefined;
        if (policy.mode !== 'workspace-write')
            return [];
        return [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
            .filter((root) => typeof root === 'string' && root !== '');
    };
    const definitions = buildDefinitions({ observations, sandboxMode, writeRoots });
    const mount = (inner) => {
        const disposers = [];
        for (const definition of definitions) {
            try {
                disposers.push(inner.tools.register(definition));
            }
            catch (error) {
                ctx.logger?.error?.(`dsh-ops-surface: cannot register ${definition.name}: ${String(error)}`);
            }
        }
        // Observation state is per-agent even when denial is disabled; clear it on
        // disposal in both modes so a resumed session id cannot inherit old ranges.
        if (typeof inner.on === 'function') {
            inner.on('agent/disposed', payload => {
                const agent = payload?.agent;
                if (agent === null || typeof agent !== 'object')
                    return;
                const session = agent.session?.id;
                if (typeof session === 'string')
                    observations.clear(session);
            });
        }
        if (config.hideOfficial !== false)
            mountDenial(inner, hidden);
        ctx.effect?.(() => () => {
            for (const dispose of disposers.splice(0)) {
                try {
                    dispose();
                }
                catch { /* best effort */ }
            }
        }, 'dsh-ops-surface tools');
    };
    if (typeof ctx.inject === 'function')
        ctx.inject(['tools'], mount);
    else
        mount(ctx);
}
/**
 * Deny the superseded host tools inside each agent scope.
 *
 * Deny-only and liftable, with no readiness proof and no assembly hook: the
 * worst case is that the model sees both surfaces for one scope, which is
 * recoverable, unlike a blocked prompt assembly.
 */
function mountDenial(ctx, hidden) {
    const lifts = new Map();
    const hide = (agent) => {
        if (agent === null || typeof agent !== 'object' || lifts.has(agent))
            return;
        const scoped = agent.ctx?.tools;
        if (typeof scoped?.restrict !== 'function')
            return;
        try {
            lifts.set(agent, scoped.restrict({ deny: OFFICIAL_FILE_TOOLS }));
            hidden.add(agent);
        }
        catch { /* keep both surfaces */ }
    };
    if (typeof ctx.on === 'function') {
        ctx.on('agent/created', payload => { hide(payload?.agent); });
        ctx.on('agent/disposed', payload => {
            const agent = payload?.agent;
            if (agent === null || typeof agent !== 'object')
                return;
            const lift = lifts.get(agent);
            lifts.delete(agent);
            hidden.delete(agent);
            try {
                lift?.();
            }
            catch { /* best effort */ }
        });
        // Paid only when a model calls a name this scope denied. The alternative is
        // `unknown tool "read"` and a wasted request spent guessing the prefix.
        ctx.on('tools/pre-execute', (exec, next) => {
            try {
                const call = exec;
                // An agent that predates this plugin — a live enable, or a session that
                // was already running — never saw `agent/created`. Scatter the
                // restriction on its first call so the toggle converges without a new
                // session; `hide` is idempotent.
                hide(call.agent);
                const name = typeof call?.name === 'string' ? call.name : '';
                const replacement = REPLACEMENTS[name];
                if (replacement === undefined || !hidden.has(call.agent))
                    return next();
                return { kind: 'deny', reason: `${name} is not available in this session: ${replacement}` };
            }
            catch {
                return next();
            }
        }, { global: true });
        // Live agents that already exist: restrict them now instead of waiting for
        // their next call.
        try {
            const agents = ctx.get?.('agents');
            for (const agent of agents?.list?.() ?? [])
                hide(agent);
        }
        catch { /* the per-call path still converges */ }
    }
    ctx.effect?.(() => () => {
        for (const agent of [...lifts.keys()]) {
            const lift = lifts.get(agent);
            lifts.delete(agent);
            hidden.delete(agent);
            try {
                lift?.();
            }
            catch { /* best effort */ }
        }
    }, 'dsh-ops-surface denial');
}
