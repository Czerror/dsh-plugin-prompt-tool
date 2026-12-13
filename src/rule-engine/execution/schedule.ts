import type { ActionStage, RuleExecutionPoint } from '../compile/execution-point.ts'

interface Order {
  sequence: number
  sourceModuleId: string
  ruleIndex: number
  ruleActionIndex: number
}

interface Handler extends Order {
  point: RuleExecutionPoint & { waterfallPosition: string }
  handler: unknown
}

interface Contributions {
  handlers: Handler[]
  personas: Order[]
  subagentParams: Order[]
}

interface TextHandler {
  channel: string
  handler: unknown
  config: {
    runtimePoint: Handler['point']
    runtimeOrder: number
    sourceModuleId: string
    runtimeRuleIndex: number
    ruleActionIndex?: number
  }
}

export const compareEntries = (a: Order, b: Order) =>
  a.sequence - b.sequence || a.sourceModuleId.localeCompare(b.sourceModuleId)
  || a.ruleIndex - b.ruleIndex || a.ruleActionIndex - b.ruleActionIndex

export function scheduleActions(records: Iterable<Contributions>, layers: TextHandler[]) {
  const points = new Map<string, { point: Handler['point']; handlers: Handler[] }>()
  const stages = new Map<ActionStage, Handler[]>()
  const personas: Order[] = []
  const subagentParams: Order[] = []
  const add = (entry: Handler) => {
    const { point } = entry
    for (const stage of point.stages) {
      if (!['tool-surface', 'tool-description', 'context-replacement', 'result-text'].includes(stage)) continue
      let entries = stages.get(stage)
      if (!entries) { entries = []; stages.set(stage, entries) }
      entries.push(entry)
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
  for (const { channel, handler, config } of layers) {
    add({
      point: { ...config.runtimePoint, channel }, handler,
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
