import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonSchemaNode, ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools'
import { assertObjectJsonSchema, assertSupportedJsonSchema, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { executableToolDefinition, type toolScopeSnapshot } from './tool-scope.ts'
import { type ScopeKey, scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import { record } from './registry/definitions.ts'
import { cordisRoot } from './shared.ts'

const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/
export const DELEGATE_TARGET = Symbol.for('prompt-tool:delegate-target')
export type DelegatingTool = ToolDefinition & { [DELEGATE_TARGET]?: string }
type Aliases = Map<string, ToolDefinition>
const aliasesByRoot = new WeakMap<object, Map<ScopeKey | undefined, Aliases>>()

export function rememberDelegateTool(ctx: Context, definition: ToolDefinition) {
  const root = cordisRoot(ctx)
  if (root === undefined) return
  let scopes = aliasesByRoot.get(root)
  if (scopes === undefined) aliasesByRoot.set(root, scopes = new Map<ScopeKey | undefined, Aliases>())
  const scope = scopeOf(ctx)
  let aliases = scopes.get(scope)
  if (aliases === undefined) scopes.set(scope, aliases = new Map<string, ToolDefinition>())
  aliases.set(definition.name, definition)
  return () => {
    if (aliases.get(definition.name) === definition) aliases.delete(definition.name)
    if (aliases.size === 0) scopes.delete(scope)
  }
}

export function delegateNamesFor(agent: Agent) {
  const root = cordisRoot(agent.ctx)
  const scopes = root && aliasesByRoot.get(root)
  return new Set([...(scopes?.get(undefined)?.keys() ?? []),
    ...scopeChainOf(agent).flatMap(scope => [...(scopes?.get(scope)?.keys() ?? [])])])
}

function missingDependency(definition: DelegatingTool, resolve: (name: string) => ToolDefinition | undefined,
  seen: Set<ToolDefinition>, cache?: Map<ToolDefinition, string | undefined>): string | undefined {
  const target = definition?.[DELEGATE_TARGET]
  if (target === undefined) return undefined
  if (cache?.has(definition)) return cache.get(definition)
  if (seen.has(definition)) return target
  seen.add(definition)
  const dependency = resolve(target)
  const missing = dependency === undefined ? target : missingDependency(dependency, resolve, seen, cache)
  cache?.set(definition, missing)
  return missing
}

export function toolDependenciesReady(tools: unknown, definition: DelegatingTool, agent: unknown, toolStep: ToolStep, seen?: Set<ToolDefinition>) {
  if (definition?.[DELEGATE_TARGET] === undefined) return true
  return missingDependency(definition, name => executableToolDefinition(tools, name, agent, toolStep), seen ?? new Set()) === undefined
}

export type VisibilityObserver = (snapshot: ReturnType<typeof toolScopeSnapshot> | undefined, missing: ReturnType<typeof delegateDependencyLookup>) => void

export function delegateDependencyLookup(visible: readonly ToolDefinition[]) {
  const definitions = new Map<string, DelegatingTool>(visible.map(tool => [tool.name, tool]))
  const resolve = (name: string) => definitions.get(name)
  const cache = new Map<ToolDefinition, string | undefined>()
  return (name: string) => {
    const definition = resolve(name)
    if (definition === undefined) return name
    if (definition[DELEGATE_TARGET] === undefined) return undefined
    return missingDependency(definition, resolve, new Set(), cache)
  }
}

export interface CustomToolDefinition {
  id: string
  name: string
  description: string
  enabled?: boolean
  timeoutMs?: number
  parameters?: JsonSchemaNode & ToolDefinition['parameters']
  output: { schema: JsonSchemaNode }
  execute:
    | { kind: 'shell'; command: string; shell?: string; env?: Record<string, string> }
    | { kind: 'http'; url: string; method?: string; headers?: Record<string, string>; body?: unknown }
    | { kind: 'delegate'; tool: string; args?: Record<string, unknown> }
    | { kind: 'fs'; action: string; path: string; content?: string }
    | { kind: 'ask-user'; question?: string }
}

const hasStringValues = (value: Record<string, unknown>): value is Record<string, string> =>
  Object.values(value).every(entry => typeof entry === 'string')

export function validateDefinition(def: unknown): asserts def is CustomToolDefinition {
  if (!record(def)) throw new TypeError('tool definition must be an object')
  if (typeof def.id !== 'string' || def.id.trim().length === 0) throw new TypeError('tool definition needs a non-empty string id')
  if (typeof def.name !== 'string' || !TOOL_NAME_RE.test(def.name)) {
    throw new TypeError(`tool name ${JSON.stringify(def.name)} must match ${TOOL_NAME_RE}`)
  }
  if (def.name === RUN_CODE_NAME) throw new TypeError(`tool ${def.id}: ${RUN_CODE_NAME} is reserved for PTC`)
  if (typeof def.description !== 'string' || def.description.trim().length === 0) {
    throw new TypeError(`tool ${def.id}: description is required`)
  }
  if (def.scope !== undefined) {
    throw new TypeError(`tool ${def.id}: customTools.scope is not supported (a custom tool carries no per-tool scope)`)
  }
  if (def.parameters !== undefined) {
    assertObjectJsonSchema(def.parameters)
  }
  const output = def.output
  if (!record(output)) {
    throw new TypeError(`tool ${def.id}: output is required`)
  }
  assertSupportedJsonSchema(output.schema)
  const exec = def.execute
  if (!record(exec)) {
    throw new TypeError(`tool ${def.id}: execute is required`)
  }
  if (typeof exec.kind !== 'string' || !['shell', 'http', 'delegate', 'fs', 'ask-user'].includes(exec.kind)) {
    throw new TypeError(`tool ${def.id}: execute.kind must be shell/http/delegate/fs/ask-user`)
  }
  if (exec.kind === 'shell' && (typeof exec.command !== 'string' || exec.command.trim().length === 0)) {
    throw new TypeError(`tool ${def.id}: execute.command is required for shell`)
  }
  if (exec.kind === 'http' && (typeof exec.url !== 'string' || exec.url.trim().length === 0)) {
    throw new TypeError(`tool ${def.id}: execute.url is required for http`)
  }
  if (exec.kind === 'delegate') {
    if (typeof exec.tool !== 'string' || exec.tool.length === 0) {
      throw new TypeError(`tool ${def.id}: execute.tool is required for delegate`)
    }
    if (exec.tool === def.name) throw new TypeError(`tool ${def.id}: delegate cannot target the same tool name (递归)`)
  }
  if (exec.kind === 'fs' && (typeof exec.action !== 'string'
    || (!['read', 'write', 'append', 'list', 'delete'].includes(exec.action) && !exec.action.includes('{{args.')))) {
    throw new TypeError(`tool ${def.id}: execute.action must be read/write/append/list/delete (or {{args.*}} template) for fs`)
  }
  if (def.enabled !== undefined && typeof def.enabled !== 'boolean') {
    throw new TypeError(`tool ${def.id}: enabled must be a boolean`)
  }
  if (def.timeoutMs !== undefined && (typeof def.timeoutMs !== 'number' || !Number.isSafeInteger(def.timeoutMs) || def.timeoutMs <= 0 || def.timeoutMs > 2_147_483_647)) {
    throw new TypeError(`tool ${def.id}: timeoutMs must be an integer from 1 to 2147483647`)
  }
  for (const field of ['command', 'shell', 'url', 'method', 'tool', 'action', 'path', 'content', 'question']) {
    if (exec[field] !== undefined && typeof exec[field] !== 'string') {
      throw new TypeError(`tool ${def.id}: execute.${field} must be a string`)
    }
  }
  if (typeof exec.shell === 'string' && (exec.shell.trim().length === 0 || exec.shell.includes('\0'))) {
    throw new TypeError(`tool ${def.id}: execute.shell must be a non-empty executable name or path without NUL`)
  }
  if (typeof exec.method === 'string' && !/^\{\{args\.[A-Za-z0-9_.]+\}\}$/.test(exec.method) && (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(exec.method)
    || ['CONNECT', 'TRACE', 'TRACK'].includes(exec.method.toUpperCase()))) {
    throw new TypeError(`tool ${def.id}: execute.method must be a supported HTTP method token`)
  }
  if (exec.kind === 'fs' && (typeof exec.path !== 'string' || exec.path.includes('\0'))) {
    throw new TypeError(`tool ${def.id}: execute.path must be a string without NUL for fs`)
  }
  for (const field of ['env', 'headers', 'args']) {
    const value = exec[field]
    if (value === undefined) continue
    if (!record(value)) {
      throw new TypeError(`tool ${def.id}: execute.${field} must be an object`)
    }
    if (field === 'args') continue
    if (!hasStringValues(value)) {
      throw new TypeError(`tool ${def.id}: execute.${field} values must be strings`)
    }
    if (field === 'env' && Object.entries(value).some(([key, entry]) => key.length === 0 || /[=\0]/.test(key) || entry.includes('\0'))) {
      throw new TypeError(`tool ${def.id}: execute.env must contain valid environment names and values`)
    }
    if (field === 'headers') {
      try { new Headers(value) } catch {
        throw new TypeError(`tool ${def.id}: execute.headers must contain valid HTTP names and values`)
      }
    }
  }
  let serialized
  try { serialized = JSON.stringify(def) } catch {
    throw new TypeError(`tool ${def.id}: definition must be JSON serializable`)
  }
  if (Buffer.byteLength(serialized, 'utf8') > 1_048_576) {
    throw new TypeError(`tool ${def.id}: definition must not exceed 1048576 UTF-8 bytes`)
  }
}
