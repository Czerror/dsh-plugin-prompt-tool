import { isLegacyDataTool, MODULE_TOOL_NAMES } from '../shared/capabilities/catalog.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonSchemaNode, ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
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

const JSON_SCHEMA_TYPES = new Set<unknown>(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'])
const JSON_SCHEMA_ANNOTATIONS = new Set(['description', 'title', 'default', 'examples'])

export function validateJsonSchemaNode(node: unknown, path: string, seen = new Set<object>()) {
  if (!record(node)) {
    throw new TypeError(`${path} must be an object`)
  }
  if (seen.has(node)) throw new TypeError(`${path} is circular`)
  seen.add(node)
  try {
    if (node.type !== undefined) {
      if (!JSON_SCHEMA_TYPES.has(node.type)) {
        throw new TypeError(`${path}.type must be one of ${[...JSON_SCHEMA_TYPES].join('/')} (dsh-tools DSL 形态 'json'/'oneOf' 未在物化时转换)`)
      }
      if (node.type === 'object') {
        if (node.properties !== undefined) {
          if (node.properties === null || typeof node.properties !== 'object' || Array.isArray(node.properties)) {
            throw new TypeError(`${path}.properties must be an object of schemas`)
          }
          for (const [key, child] of Object.entries(node.properties)) {
            validateJsonSchemaNode(child, `${path}.properties.${key}`, seen)
          }
        }
        if (node.required !== undefined) {
          if (!Array.isArray(node.required) || node.required.some((item) => typeof item !== 'string')) {
            throw new TypeError(`${path}.required must be an array of property names`)
          }
        }
        if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
          throw new TypeError(`${path}.additionalProperties must be a boolean`)
        }
      }
      if (node.type === 'array' && node.items !== undefined) {
        validateJsonSchemaNode(node.items, `${path}.items`, seen)
      }
    } else if (Array.isArray(node.oneOf)) {
      if (node.oneOf.length < 2) throw new TypeError(`${path}.oneOf needs at least two branches`)
      for (const [index, branch] of node.oneOf.entries()) {
        validateJsonSchemaNode(branch, `${path}.oneOf[${index}]`, seen)
      }
    } else if (!Object.keys(node).every((key) => JSON_SCHEMA_ANNOTATIONS.has(key))) {
      throw new TypeError(`${path} must declare type or oneOf (or contain annotations only)`)
    }
  } finally {
    seen.delete(node)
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

function delegateTarget(tool: string, args: unknown) {
  if (!isLegacyDataTool(tool)) return tool
  const action = record(args) && typeof args.action === 'string' ? args.action : ''
  const ledger = tool === 'soul_ledger'
  if ((ledger ? ['list', 'recall', 'resume', 'detail'] : ['status', 'check', 'pending']).includes(action)) return MODULE_TOOL_NAMES.dataRead
  if ((ledger ? ['append', 'close'] : ['learn', 'consolidate', 'assist']).includes(action)) return MODULE_TOOL_NAMES.dataWrite
  throw new TypeError(`旧委托 ${tool} 需要明确的有效 args.action，请改用 read_data 或 write_data`)
}

export function canonicalToolDefinition<T extends CustomToolDefinition>(def: T): T {
  const exec = def.execute
  if (exec.kind !== 'delegate' || !isLegacyDataTool(exec.tool)) return def
  return { ...def, execute: { ...exec, tool: delegateTarget(exec.tool, exec.args), args: { ...exec.args, resource: 'record' } } }
}

const hasStringValues = (value: Record<string, unknown>): value is Record<string, string> =>
  Object.values(value).every(entry => typeof entry === 'string')

/** 非法定义抛 `TypeError` */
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
    validateJsonSchemaNode(def.parameters, `tool ${def.id}: parameters`)
  }
  const output = def.output
  if (!record(output)) {
    throw new TypeError(`tool ${def.id}: output is required`)
  }
  validateJsonSchemaNode(output.schema, `tool ${def.id}: output.schema`)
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
    if (exec.tool === def.name || delegateTarget(exec.tool, exec.args) === def.name) throw new TypeError(`tool ${def.id}: delegate cannot target the same tool name (递归)`)
    if (['character_import', 'character_list', 'character_apply', 'character_remove', 'character_delete',
      'world_book_list', 'world_book_upsert', 'world_book_delete', 'world_book_read_memory', 'session_var'].includes(exec.tool)) {
      throw new TypeError(`tool ${def.id}: delegate ${exec.tool} 已退役；请重新导入或显式转换为模块工具`)
    }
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
