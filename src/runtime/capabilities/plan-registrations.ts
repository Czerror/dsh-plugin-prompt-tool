import { isDeepStrictEqual } from 'node:util'
import type { PreparedAssembly } from './prepare-module.ts'
import { isCapabilityDisabled, type PreparedCapability } from './prepare-providers.ts'
import { MODEL_DISCOVERY_TOOL } from './official-provider.ts'

export interface Registration {
  capability: PreparedCapability
  owners: PreparedAssembly[]
}

export function sameProvider(a: PreparedCapability, b: PreparedCapability): boolean {
  return a.id === b.id && a.mode === b.mode && isDeepStrictEqual(a.config, b.config) && isDeepStrictEqual(a.tools, b.tools)
}

function canShareTool(name: string, first: PreparedCapability, second: PreparedCapability) {
  if (first.use === 'plugin.retrieval' && second.use === first.use) return true
  return name === MODEL_DISCOVERY_TOOL && [first, second].every(row =>
    (row.use === 'official.subagent' || row.use === 'official.subagent-fork') && row.config.modelDiscovery === true)
}

function delegateTargets(capability: PreparedCapability) {
  if (capability.use !== 'plugin.custom-tools' || !Array.isArray(capability.config.tools)) return []
  return capability.config.tools.flatMap(tool =>
    tool.enabled !== false && tool.execute.kind === 'delegate' ? [String(tool.execute.tool)] : [])
}

function* registrationUnits(capabilities: PreparedCapability[]) {
  for (const capability of capabilities) {
    if (isCapabilityDisabled(capability)) continue
    if (capability.use !== 'plugin.custom-tools') {
      yield capability
      continue
    }
    const definitions = capability.config.tools as { id: string; name: string; enabled?: boolean }[]
    for (const tool of definitions) {
      if (tool.enabled === false) continue
      yield {
        ...capability, id: capability.id + ':' + tool.id, tools: [tool.name],
        config: { ...capability.config, tools: [tool] },
      }
    }
  }
}

export function planRegistrations(sources: PreparedAssembly[]): Map<string, Registration> {
  const requests = new Map<string, Registration>()
  const provides = new Map<string, string>()
  for (const source of sources) {
    for (const capability of registrationUnits(source.modules)) {
      const owner = capability.shared ? null : source.moduleId
      const key = JSON.stringify([owner, capability.id, capability.mode === 'inherit'])
      const current = requests.get(key)
      if (current) {
        if (!sameProvider(current.capability, capability)) {
          throw new Error(`能力 ${capability.use} 配置冲突，来源模块 ${current.owners.map(item => item.moduleId).join('、')}、${source.moduleId}`)
        }
        current.owners.push(source)
        continue
      }
      if (capability.mode !== 'inherit') {
        for (const name of capability.tools) {
          const provider = provides.get(name)
          if (provider && !canShareTool(name, requests.get(provider)!.capability, capability)) {
            const other = requests.get(provider)!
            throw new Error(`工具 ${name} 重复，来源模块 ${other.owners[0]!.moduleId}、${source.moduleId}`)
          }
          provides.set(name, key)
        }
      }
      requests.set(key, { capability, owners: [source] })
    }
  }
  const ordered = new Map<string, Registration>()
  const visiting = new Set<string>()
  const visit = (key: string): void => {
    if (ordered.has(key)) return
    const entry = requests.get(key)!
    if (visiting.has(key)) throw new Error(`模块工具委派存在循环依赖，涉及 ${entry.owners[0]!.moduleId}`)
    visiting.add(key)
    for (const target of delegateTargets(entry.capability)) {
      const provider = provides.get(target)
      if (provider) visit(provider)
    }
    visiting.delete(key)
    ordered.set(key, entry)
  }
  for (const [key, entry] of requests) if (entry.capability.use === 'plugin.presentation') visit(key)
  for (const key of requests.keys()) visit(key)
  return ordered
}
