/**
 * A real host for the reshaped surface: real Cordis context, real tool registry,
 * real system-prompt assembly, real filesystem backend. Nothing stubbed except
 * the sandbox policy, which is one function.
 */
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'

process.env.DSH_HOME ??= mkdtempSync(path.join(os.tmpdir(), 'dsh-ops-surface-test-'))

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import FileSystem from '@deepseek-ai/dsh-fs-local'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import * as Surface from '../lib/index.js'

/** Boot a host with this plugin mounted, plus one agent scope rooted at `root`. */
export async function boot({ root, mode = 'danger-full-access', config = {}, withPrompt = true, withOfficial = false, withSandbox = true } = {}) {
  const ctx = new Context()
  ctx.logger.level = 0
  if (withPrompt) await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(FileSystem, {})
  if (withOfficial) {
    const Subprocess = (await import('@deepseek-ai/dsh-subprocess-local')).default
    const Sandbox = (await import('@deepseek-ai/dsh-sandbox-local')).default
    const FsTools = await import('@deepseek-ai/dsh-tool-fs')
    const SearchTools = await import('@deepseek-ai/dsh-tool-fs-search')
    await ctx.plugin(Subprocess)
    await ctx.plugin(Sandbox, {})
    await ctx.plugin(FsTools, {})
    await ctx.plugin(SearchTools, { sampleOverCapGlobResults: false })
  }
  if (withSandbox) {
    await ctx.plugin((inner) => inner.provide('sandboxPolicy', {
      resolve: ({ session }) => ({ mode: session?.mode ?? mode, workspaceRoot: root, sessionId: session?.id ?? 'test' }),
    }))
  }
  await ctx.plugin(Surface, config)
  const presetScope = createScope(ctx, { preset: 'surface-test' }).ctx
  const agent = { id: `agent-${Math.random().toString(16).slice(2)}`, session: { id: `session-${Math.random().toString(16).slice(2)}`, mode, header: { cwd: root } } }
  await presetScope.plugin({ inject: ['tools'], apply(inner) { agent.ctx = createScope(inner, agent, { parent: scopeOf(presetScope) }).ctx } })
  await ctx.serial('agent/created', { agent, source: 'startup' })
  return { ctx, agent, scope: scopeOf(presetScope) }
}

/** Call one tool the way the loop does: execute, then render. */
export async function call(ctx, name, args, agent) {
  const definition = ctx.get('tools').get(name, agent)
  if (definition === undefined) throw new Error(`tool "${name}" is not registered (have: ${ctx.get('tools').schemas(agent).map((s) => s.name).join(', ')})`)
  const value = await definition.execute(args, { callId: `call-${Math.random().toString(16).slice(2, 8)}`, name, arguments: args, signal: new AbortController().signal, agent })
  const content = definition.output.render(args, value)
  return { value, text: content.filter((block) => block.type === 'text').map((block) => block.text).join('\n') }
}

/** The names visible in one agent scope. */
export function names(ctx, agent) {
  return ctx.get('tools').schemas(agent).map((schema) => schema.name).sort()
}

/** The assembled prompt sections visible to one agent. */
export async function sections(ctx, agent) {
  const assembly = await ctx.get('systemPrompt').assemble({ scope: agent, agent, signal: new AbortController().signal })
  return assembly.sections
}

export async function shutdown(ctx) { await ctx.fiber.dispose() }
