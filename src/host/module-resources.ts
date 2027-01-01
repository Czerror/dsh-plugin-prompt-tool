import { basename } from 'node:path'
import { capabilityDefinition } from '../shared/capabilities/catalog.ts'
import { parseResourceRefs, resourceRefKey, type ModuleResources, type ResourceRef } from '../shared/resource-refs.ts'
import { enabledModuleIds, enableModuleWithOrder } from './config-store.ts'
import { enabledRuleAudiences, runtimeDeclarations } from './module-capability-compat.ts'
import { installComposedModule } from './module-catalog.ts'
import { appendModuleConfigOrder } from './module-config-order.ts'
import { userModulesDir } from './module-dirs.ts'
import { assertModuleDirectory } from './module-install.ts'
import { validateName } from './module-name.ts'
import { resolveModuleFacts, resolveModuleParams } from './module-params.ts'
import { assertCrossModuleGroups } from './module-rule-groups.ts'
import { loadModuleDefinition, prepareModuleChanges, type ModuleDefinitionSnapshot } from './module-slices.ts'
import { moduleSpecFromSnapshot } from './module-spec.ts'
import { failureReason, ModuleWriteError, record, rulesConflict } from './module-write.ts'

export function moduleResources(snapshot: ModuleDefinitionSnapshot): ModuleResources {
  const spec = moduleSpecFromSnapshot(snapshot)
  const moduleId = spec.id
  const resources: ModuleResources['resources'] = []
  if (enabledRuleAudiences(spec).size) {
    for (const rule of snapshot.rules) {
      resources.push({ ref: { kind: 'rule', moduleId, ruleId: rule.id }, name: rule.name || rule.id })
    }
  }
  for (const key of Object.keys(snapshot.variables)) resources.push({ ref: { kind: 'variable', moduleId, key }, name: key })
  const facts = resolveModuleFacts(spec, resolveModuleParams(spec))
  const offered = new Set<string>()
  for (const { use, audience, mode } of runtimeDeclarations(spec, facts)) {
    if (mode === 'disable' || use === 'plugin.rules') continue
    if (use === 'plugin.custom-tools') {
      for (const tool of spec.customTools ?? []) {
        if (!record(tool) || typeof tool.id !== 'string' || tool.enabled === false) continue
        add({ kind: 'tool', moduleId, toolId: tool.id.trim() }, String(tool.name || tool.id))
      }
    } else {
      add({ kind: 'capability', moduleId, use, ...(audience && { audience }) }, capabilityDefinition(use).title)
    }
  }
  function add(ref: ResourceRef, name: string) {
    const id = resourceRefKey(ref)
    if (!offered.has(id)) resources.push({ ref, name })
    offered.add(id)
  }
  return { revision: snapshot.revision, resources, resourceRefs: spec.resourceRefs ?? [] }
}

function directRules(input: unknown, refs: ResourceRef[]) {
  const byModule = new Map<string, Set<string>>()
  if (input === undefined) return byModule
  if (!Array.isArray(input)) throw new ModuleWriteError('请指定要停用的原规则')
  const selected = new Set(refs.filter(ref => ref.kind === 'rule' && ref.enabled !== false).map(resourceRefKey))
  for (const item of input) {
    if (!record(item) || typeof item.moduleId !== 'string' || typeof item.ruleId !== 'string'
      || !selected.has(resourceRefKey({ kind: 'rule', moduleId: item.moduleId, ruleId: item.ruleId }))) {
      throw new ModuleWriteError('只能停用本次引用并启用的原规则')
    }
    const ids = byModule.get(item.moduleId) ?? new Set<string>()
    ids.add(item.ruleId)
    byModule.set(item.moduleId, ids)
  }
  return byModule
}

export async function composeModule(dir: string | undefined, input: Record<string, unknown>, warn?: (message: string) => void) {
  if (!Array.isArray(input.resourceRefs)) throw new ModuleWriteError('缺少模块资源引用')
  const refs = parseResourceRefs(input.resourceRefs)
  const target = dir ? loadModuleDefinition(dir) : undefined
  if (target) {
    if (input.name !== undefined) throw new ModuleWriteError('编辑引用时不能更改模块名称')
    if (input.expectedRevision !== target.revision) throw rulesConflict('目标模块已变化，请重新读取')
  } else if (input.expectedRevision !== undefined || !refs.length) throw new ModuleWriteError('新模块需要选择引用资源')

  const root = userModulesDir()
  const disable = directRules(input.disableDirect, refs)
  const commits = []
  const previous = new Set(parseResourceRefs(target?.source.resourceRefs).filter(ref => ref.enabled !== false).map(resourceRefKey))
  const changed = refs.filter(ref => ref.enabled !== false && (!previous.has(resourceRefKey(ref))
    || ref.kind === 'rule' && disable.get(ref.moduleId)?.has(ref.ruleId)))
  for (const [moduleId, requested] of Map.groupBy(changed, ref => ref.moduleId)) {
    const source = loadModuleDefinition(assertModuleDirectory(root, moduleId))
    const ids = disable.get(moduleId)
    if (ids && (!record(input.sourceRevisions) || input.sourceRevisions[moduleId] !== source.revision)) {
      throw rulesConflict(`来源模块 ${moduleId} 已变化，请重新选择规则`)
    }
    const available = new Set(moduleResources(source).resources.map(item => resourceRefKey(item.ref)))
    if (requested.some(ref => !available.has(resourceRefKey(ref)))) throw rulesConflict(`来源模块 ${moduleId} 的资源已变化，请重新选择`)
    if (ids) {
      const rules = source.rules.map(rule => ids.has(rule.id) ? { ...rule, enabled: false } : rule)
      commits.push(prepareModuleChanges(source, { ...source.source, rules }))
    }
  }

  if (changed.some(ref => ref.kind === 'rule')) {
    const active = enabledModuleIds(root)
    if (target) {
      const id = basename(target.dir)
      const proposed = { source: { ...target.source, resourceRefs: refs }, rules: target.rules }
      assertCrossModuleGroups(root, active.includes(id) ? active : [id], new Map([[id, proposed]]))
    } else assertCrossModuleGroups(root, active, undefined, refs)
  }

  let id: string
  if (target) {
    id = basename(target.dir)
    prepareModuleChanges(target, { ...target.source, resourceRefs: refs })()
  } else {
    id = installComposedModule(validateName(input.name), refs, warn)
    try {
      await enableModuleWithOrder(root, id, appendModuleConfigOrder)
    } catch (error) {
      return { id, warning: `已创建 ${id}，启用失败，未改动原规则。${failureReason(error)}` }
    }
  }
  try {
    for (const commit of commits) commit()
    return { id }
  } catch (error) {
    return { id, warning: `引用已保存，请核对原规则开关。${failureReason(error)}` }
  }
}
