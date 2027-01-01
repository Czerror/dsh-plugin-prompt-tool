import { runtimeDeclarations } from '../../host/module-capability-compat.ts'
import { resolveModuleFacts, resolveModuleParams } from '../../host/module-params.ts'
import type { ModuleSpec } from '../../host/module-spec.ts'
import { resourceRefId, resourceRefKey, type ResourceRef } from '../../shared/resource-refs.ts'
import { record } from '../../shared/values.ts'

export function projectResources(spec: ModuleSpec, refs: ReadonlyMap<string, ResourceRef>, direct: boolean,
  warn: (message: string) => void): ModuleSpec | undefined {
  const moduleId = spec.id
  const missing = new Map(refs)
  const selected = (ref: ResourceRef) => {
    const key = resourceRefKey(ref)
    missing.delete(key)
    return refs.has(key)
  }
  const rules = (spec.rules ?? []).flatMap(rule => {
    if (selected({ moduleId, kind: 'rule', ruleId: rule.id })) return rule.enabled === false ? [{ ...rule, enabled: true }] : [rule]
    return direct ? [rule] : []
  })
  const customTools = (spec.customTools ?? []).filter(tool => record(tool) && typeof tool.id === 'string'
    && tool.enabled !== false && selected({ moduleId, kind: 'tool', toolId: tool.id.trim() }))
  const facts = resolveModuleFacts(spec, resolveModuleParams(spec))
  const capabilities = runtimeDeclarations(spec, facts).filter(row => {
    if (row.mode === 'disable') return false
    if (row.use === 'plugin.rules') return rules.length > 0
    if (row.use === 'plugin.custom-tools') return customTools.length > 0
    return selected({ moduleId, kind: 'capability', use: row.use, audience: row.audience })
  })
  for (const ref of missing.values()) warn(`模块资源引用已失效：${moduleId} / ${ref.kind} / ${resourceRefId(ref)}`)
  if (direct) return { ...spec, rules }
  if (!capabilities.length) return
  return { ...spec, rules, modules: undefined, capabilities, customTools }
}
