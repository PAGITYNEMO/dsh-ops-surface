/**
 * The wire budget gate.
 *
 * The repository this refactor comes from gates file length (1000 lines) and
 * output bytes (64 KiB), but never the number its README opens with: tokens on
 * the wire. This file is that gate. It measures the exact JSON the host
 * transmits — `{name, description, parameters}` per tool, the only fields
 * `schemas()` whitelists — with a real BPE tokenizer.
 */
import { Tiktoken } from 'js-tiktoken/lite'
import cl100k from 'js-tiktoken/ranks/cl100k_base'
import { DESCRIPTIONS, PARAMETERS, TOOL_NAMES, TOOL_WIRE_BUDGET_TOKENS, publicName } from '../lib/contract.js'

const enc = new Tiktoken(cl100k)
export const tokens = (text) => enc.encode(text).length

/** What the provider actually receives for one tool. */
export function wireSchema(key) {
  return { name: publicName(key), description: DESCRIPTIONS[key], parameters: PARAMETERS[key] }
}

export function measureWire() {
  const perTool = Object.fromEntries(TOOL_NAMES.map((key) => [publicName(key), tokens(JSON.stringify(wireSchema(key)))]))
  const total = Object.values(perTool).reduce((sum, value) => sum + value, 0)
  return { perTool, total }
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === `file:///${entry.replace(/\\/g, '/')}`) {
  const { perTool, total } = measureWire()
  console.log(JSON.stringify({ perTool, total, budget: TOOL_WIRE_BUDGET_TOKENS, ok: total <= TOOL_WIRE_BUDGET_TOKENS }, null, 2))
  process.exit(total <= TOOL_WIRE_BUDGET_TOKENS ? 0 : 1)
}
