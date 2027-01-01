export type ActionStage =
  | 'event' | 'registration' | 'layer' | 'pre-step' | 'instruction-policy'
  | 'host-control' | 'persona' | 'subagent-params' | 'auxiliary-dispatch'
  | 'tool-surface' | 'tool-description' | 'context-replacement' | 'result-text'
  | 'request-params' | 'request-retry'

interface Point { channel: string; phase: string }

export interface RuleExecutionPoint extends Point {
  lifecycle: 'registration' | 'event'
  stages: readonly ActionStage[]
}

export const DEFAULT_INJECTION_LAYER = 'pre-step'

export function isFixedRegistration(config: unknown, layer?: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !('params' in config)) return false
  if ((('layer' in config ? config.layer : undefined) ?? layer) !== 'system-section') return false
  const params = config.params
  return !!params && typeof params === 'object' && (('complete' in params && params.complete === true)
    || ('suppressRuntimeContext' in params && params.suppressRuntimeContext === true))
}

export function injectionLayer(config: unknown, ruleLayer?: string): string | undefined {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return undefined
  const layer = ('layer' in config ? config.layer : undefined) ?? ruleLayer ?? DEFAULT_INJECTION_LAYER
  return typeof layer === 'string' ? layer : undefined
}

export function injectionExecution(config: unknown, ruleLayer: string | undefined, points: Record<string, Point>): RuleExecutionPoint | undefined {
  const layer = injectionLayer(config, ruleLayer)
  if (layer === undefined || !Object.hasOwn(points, layer)) return undefined
  const fixed = isFixedRegistration(config, layer)
  return {
    ...points[layer]!,
    lifecycle: fixed ? 'registration' : 'event',
    stages: [fixed ? 'registration' : layer === 'pre-step' ? 'pre-step' : 'layer'],
  }
}

export function eventExecution(
  { channel, phase }: Point,
  candidates: readonly ActionStage[],
  action: Record<string, unknown>,
): RuleExecutionPoint {
  const stages = candidates.filter(stage => {
    if (stage === 'result-text') return action.action === 'edit-text'
    if (stage !== 'tool-description' && stage !== 'context-replacement') return true
    const target = action.target as { toolDescriptions?: unknown[]; skillDescriptions?: unknown[]; contexts?: { replace?: unknown[] } } | undefined
    if (stage === 'context-replacement') return !!target?.contexts?.replace?.length
    return !!(target?.toolDescriptions?.length || target?.skillDescriptions?.length)
  })
  if (action.kind === 'auxiliary-dispatch' && (action.trigger === 'interval' || action.trigger === 'manual')) phase = action.trigger
  return { channel, phase, lifecycle: 'event', stages }
}
