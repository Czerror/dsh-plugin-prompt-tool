import { isWorkbenchModuleId } from './module-ids.ts'
import { record } from './values.ts'

export type ResourceRef = { moduleId: string; enabled?: boolean } & (
  | { kind: 'rule'; ruleId: string }
  | { kind: 'variable'; key: string; as?: string }
  | { kind: 'capability'; use: string; audience?: 'main' | 'subagent' }
  | { kind: 'tool'; toolId: string }
)

export interface ModuleResources {
  revision: string
  resources: Array<{ ref: ResourceRef; name: string }>
  resourceRefs: ResourceRef[]
}

export interface ComposeModuleRequest {
  moduleId?: string
  name?: string
  expectedRevision?: string
  resourceRefs: ResourceRef[]
  disableDirect?: Array<{ moduleId: string; ruleId: string }>
  sourceRevisions?: Record<string, string>
}

export function resourceRefId(ref: ResourceRef): string {
  return ref.kind === 'rule' ? ref.ruleId : ref.kind === 'variable' ? ref.key : ref.kind === 'tool' ? ref.toolId : ref.use
}

export function resourceRefKey(ref: ResourceRef): string {
  return JSON.stringify([ref.moduleId, ref.kind, resourceRefId(ref), ref.kind === 'capability' ? ref.audience : undefined])
}

function isResourceRef(value: unknown): value is ResourceRef {
  if (!record(value) || !isWorkbenchModuleId(value.moduleId)
    || value.enabled !== undefined && typeof value.enabled !== 'boolean') return false
  const fields = (...extra: string[]) => Object.keys(value).every(key => ['moduleId', 'kind', 'enabled', ...extra].includes(key))
  const name = (key: unknown) => typeof key === 'string' && key.trim().length > 0
  switch (value.kind) {
    case 'rule': return fields('ruleId') && name(value.ruleId)
    case 'variable': return fields('key', 'as') && name(value.key) && (value.as === undefined || name(value.as))
    case 'tool': return fields('toolId') && name(value.toolId)
    case 'capability': return fields('use', 'audience') && name(value.use)
      && value.use !== 'plugin.rules' && value.use !== 'plugin.custom-tools'
      && (value.audience === undefined || value.audience === 'main' || value.audience === 'subagent')
    default: return false
  }
}

export function parseResourceRefs(value: unknown): ResourceRef[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isResourceRef)) throw new TypeError('模块资源引用无效')
  if (new Set(value.map(resourceRefKey)).size !== value.length) throw new TypeError('同一资源只能引用一次')
  return value
}
