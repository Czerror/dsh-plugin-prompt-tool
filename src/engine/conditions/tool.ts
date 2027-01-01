import { DATA_TOOLS, isLegacyDataTool } from '../../shared/capabilities/catalog.ts'
import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { UNAVAILABLE } from './availability.ts'
import { agentOf } from './subject.ts'
import { executableToolDefinition, toolStepFor } from '../tool-scope.ts'
import { toolDependenciesReady } from '../tool-definition.ts'

export function createToolPredicate(options: Fields = {}, context: ConditionContext = {}) {
  if (Object.keys(options).some(key => key !== 'name') || typeof options.name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(options.name)) throw new TypeError('predicates: tool needs a valid name')
  const names = isLegacyDataTool(options.name) ? DATA_TOOLS : [options.name]
  const predicate: Predicate = (payload: ConditionInput) => {
    const agent = agentOf(payload)
    const tools = context.ctx?.get?.('tools')
    const input = payload?.channel === 'system-prompt/assemble' ? payload.args?.[1] : payload?.args?.[0] ?? payload
    const step = toolStepFor(input, agent)
    if (!tools || agent === undefined || step == null || step.status === 'closed') return UNAVAILABLE
    for (const name of names) {
      const definition = executableToolDefinition(tools, name, agent, step.toolStep)
      if (definition && toolDependenciesReady(tools, definition, agent, step.toolStep)) continue
      return step.status === 'sealed' && step.catalogComplete && step.projected?.has(name) === false ? false : UNAVAILABLE
    }
    return true
  }
  predicate.kind = 'tool'
  return predicate
}
