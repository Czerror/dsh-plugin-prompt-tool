import type { ActionStage } from '../compile/execution-point.ts'
import type { Entry } from '../conditions/evaluation.ts'
import type { createLayerRuntime } from '../layers.ts'
import type { BoundEntry, BoundHandler, BoundText, RuleContributions } from '../runtime/bind-rule.ts'

type Order = Pick<BoundEntry, 'sequence' | 'sourceModuleId' | 'ruleIndex' | 'ruleActionIndex'>

export type DispatchEntry = Entry & Order & Pick<BoundHandler, 'point' | 'handler' | 'miss' | 'observe'>
type Contributions = Pick<RuleContributions, 'handlers' | 'personas' | 'subagentParams'>
type TextHandlers = ReturnType<ReturnType<typeof createLayerRuntime>['entries']>

export const compareEntries = (a: Order, b: Order) =>
  a.sequence - b.sequence || a.sourceModuleId.localeCompare(b.sourceModuleId)
  || a.ruleIndex - b.ruleIndex || a.ruleActionIndex - b.ruleActionIndex

export function scheduleActions(records: Iterable<Contributions>, layers: TextHandlers) {
  const points = new Map<string, { point: DispatchEntry['point']; handlers: DispatchEntry[] }>()
  const stages = new Map<ActionStage, BoundHandler[]>()
  const personas: Contributions['personas'] = []
  const subagentParams: Contributions['subagentParams'] = []
  const add = (entry: DispatchEntry) => {
    const { point } = entry
    for (const stage of point.stages) {
      if (!['tool-surface', 'tool-description', 'context-replacement', 'result-text'].includes(stage)) continue
      let entries = stages.get(stage)
      if (!entries) { entries = []; stages.set(stage, entries) }
      entries.push(entry as BoundHandler)
    }
    if (point.stages.includes('tool-surface')) return
    const key = JSON.stringify([point.channel, point.phase, point.waterfallPosition])
    let group = points.get(key)
    if (!group) { group = { point, handlers: [] }; points.set(key, group) }
    group.handlers.push(entry)
  }
  for (const record of records) {
    for (const entry of record.handlers) add(entry)
    for (const entry of record.personas) personas.push(entry)
    for (const entry of record.subagentParams) subagentParams.push(entry)
  }
  for (const { channel, handler, config: source } of layers) {
    const config = source as BoundText
    add({
      point: { ...config.runtimePoint, channel }, handler: handler as DispatchEntry['handler'],
      sequence: config.runtimeOrder, sourceModuleId: config.sourceModuleId,
      ruleIndex: config.runtimeRuleIndex, ruleActionIndex: config.ruleActionIndex ?? 0,
    })
  }
  for (const group of points.values()) group.handlers.sort(compareEntries)
  for (const entries of stages.values()) entries.sort(compareEntries)
  return {
    points,
    personas: personas.sort(compareEntries),
    subagentParams: subagentParams.sort(compareEntries),
    toolSurfaces: stages.get('tool-surface') ?? [],
    descriptions: stages.get('tool-description') ?? [],
    resultEdits: stages.get('result-text') ?? [],
    replacesContexts: stages.has('context-replacement'),
  }
}
