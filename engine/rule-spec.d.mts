import type { RuleAudience } from './audience.mjs'
export type { RuleAudience }

export interface CompiledRuleAction {
  id: string
  kind: string
  channelOrder: number
  waterfallPosition: string
  actionIndex: number
  compiledConfig?: Record<string, unknown>
  [key: string]: unknown
}

export interface CompiledRule {
  id: string
  name?: string
  layer?: string
  enabled: boolean
  exclusive: boolean
  sequence: number
  actions: CompiledRuleAction[]
  [key: string]: unknown
}

export interface PromptConfigCompileOptions {
  templateBaseUrl?: URL
  templateModuleRoot?: URL
  strategyDir?: string
  loadTemplate?: (file: unknown) => unknown
}

export interface CompileRulesOptions {
  moduleId?: string
  ruleRevisions?: Record<string, string>
  sourceModuleId?: string
  configOrder?: Record<string, number>
  variables?: Record<string, string>
  variablesEnabled?: boolean
  contextActivationRecursive?: boolean
  promptConfigOptions?: PromptConfigCompileOptions
  ctx?: unknown
  standingMountFor?: unknown
}

export interface InjectionConfigSpec {
  id: string
  layer: string
  strategy?: string
  order?: number
  sourceKind?: string
  text?: string
  texts?: string[]
  templateFile?: string
  fill?: string
  variables?: Record<string, string>
  params?: Record<string, unknown>
}

export interface RuleEditorMeta {
  hostControls: Array<{ capability: string; scope: 'agent' | 'process'; channel: string; value: unknown; default: boolean }>
  injectionPoints: Record<string, { channel: string; phase: string }>
  predicates: Array<{ kind: string; example: Record<string, unknown> }>
  actions: Array<{
    kind: string
    example: Record<string, unknown>
    channel: string
    phase: string
    lifecycle: 'event' | 'registration'
    supportsWhen: boolean
  }>
  composites: string[]
  waterfallPositions: string[]
}

/** 非法值抛 `TypeError`。 */
export function assertRuleId(id: unknown): asserts id is string

export function compileRules(specs: readonly unknown[], options?: CompileRulesOptions): CompiledRule[]
export function ruleCrossValidation(rules: readonly CompiledRule[], moduleId: string): {
  configIds: string[]
  complete: number[]
  delivery: Array<[string, boolean]>
}
export function instantiateCompiledRules(rules: readonly CompiledRule[]): CompiledRule[]

export function completeRuleSections(rules: readonly unknown[], audience: RuleAudience): string[]



export function actionAudiences(rule: unknown, actionId: string): Set<RuleAudience>

export function injectionConfigSpec(
  rule: { id: string; layer?: string },
  action: { id: string; kind?: string; config?: unknown },
  options?: { variables?: Record<string, string>; variablesEnabled?: boolean },
): InjectionConfigSpec

export function getRuleEditorMeta(): RuleEditorMeta
