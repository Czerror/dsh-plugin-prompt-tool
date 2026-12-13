export const moduleSourceId = moduleId => `module:${moduleId}`
export const presetSourceId = id => `preset:${id}`

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function createPreStepSource(options) {
  if (!isRecord(options)) throw new TypeError('pre-step source options must be an object')
  const { sourceId, configs, ruleActions, ctx, onOutcome, promotion } = options
  if (typeof sourceId !== 'string' || sourceId.length === 0) {
    throw new TypeError('pre-step source requires a non-empty sourceId')
  }
  if (ctx === undefined || ctx === null) throw new TypeError(`pre-step source ${sourceId} requires a ctx`)
  if (!Array.isArray(configs)) throw new TypeError(`pre-step source ${sourceId}.configs must be an array`)
  if (ruleActions !== undefined && !Array.isArray(ruleActions)) {
    throw new TypeError(`pre-step source ${sourceId}.ruleActions must be an array when present`)
  }
  if (onOutcome !== undefined && typeof onOutcome !== 'function') {
    throw new TypeError(`pre-step source ${sourceId}.onOutcome must be a function when present`)
  }
  if (promotion !== undefined && (!isRecord(promotion) || !isRecord(promotion.main) || !isRecord(promotion.withSubagents))) {
    throw new TypeError(`pre-step source ${sourceId}.promotion must be a { main, withSubagents } pair when present`)
  }
  const bound = configs.map((config, index) => {
    if (!isRecord(config)) throw new TypeError(`pre-step source ${sourceId}.configs[${index}] must be an object`)
    const resolve = config.resolve
    return {
      ...config,
      ...(typeof resolve !== 'function' ? {} : {
        resolve: input => resolve({ ...input, ctx }),
      }),
    }
  })
  return {
    sourceId,
    configs: bound,
    ...(ruleActions === undefined ? {} : { ruleActions: [...ruleActions] }),
    ctx,
    ...(onOutcome === undefined ? {} : { onOutcome }),
    ...(promotion === undefined ? {} : { promotion }),
  }
}

export function promotionOwnerOf(sources) {
  const owners = sources.map(source => source.promotion).filter(owner => owner !== undefined)
  if (owners.length > 1 && owners.some(owner => owner !== owners[0])) {
    throw new TypeError('pre-step sources must share one promotion owner')
  }
  return owners[0]
}

export function composePreStepSources(sources) {
  if (!Array.isArray(sources)) throw new TypeError('pre-step sources must be an array')
  if (sources.length === 0) return { configs: [], ruleActions: [] }
  for (const source of sources) {
    if (!isRecord(source) || typeof source.sourceId !== 'string' || !Array.isArray(source.configs)) {
      throw new TypeError('pre-step sources must be objects created by createPreStepSource')
    }
  }
  const configs = sources.flatMap(source => source.configs)
  const ruleActions = sources.flatMap(source => source.ruleActions ?? [])
  const hasWork = configs.length > 0 || ruleActions.length > 0
  const promotion = promotionOwnerOf(sources)
  if (hasWork && promotion === undefined) {
    throw new TypeError('pre-step sources need one promotion owner before batch execution')
  }
  const sinks = new Map()
  const collect = (entry, sink) => {
    if (!isRecord(entry) || !isRecord(entry.rule) || typeof sink !== 'function' || sinks.has(entry.rule)) return
    sinks.set(entry.rule, sink)
  }
  for (const source of sources) {
    for (const config of source.configs) collect(config, source.onOutcome)
    for (const action of source.ruleActions ?? []) collect(action, source.onOutcome)
  }
  const report = sinks.size === 0
    ? undefined
    : (rule, channel, outcome) => {
      const sink = sinks.get(rule)
      if (sink !== undefined) sink({ ruleId: rule.id, channel, outcome })
    }
  return {
    configs,
    ruleActions,
    ...(promotion === undefined ? {} : { promotion }),
    ...(report === undefined ? {} : { report }),
  }
}
