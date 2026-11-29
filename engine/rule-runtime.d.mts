/** `rule-runtime.mjs` 的手写声明：只声明 `src/` 消费的导出。 */
import type { StandingMountFor } from './conditions/index.mjs'
import type { PromotionPool } from './promotion-pool.mjs'
import type { PreStepPromotion } from './pre-step-source.mjs'
import type { WarnOnce } from './shared.mjs'
import type { PromptSection, PromptAssembly, PromptPresentation, AssembleContext } from '@deepseek-ai/dsh-system-prompt'

/** 变量读写通道（插件侧的模块变量适配器）；引擎只按这三个方法调用。 */
export interface RuleVariableStore {
  read(moduleId: string, context?: { agent?: unknown; signal?: AbortSignal }): unknown
  readRuntime?(moduleId: string, key: string, context?: { agent?: unknown; signal?: AbortSignal }): string | undefined
  commit(moduleId: string, request: unknown, context?: { agent?: unknown; signal?: AbortSignal }): unknown
  publish(moduleId: string): void
}

/** 清单检查事实通道（宿主读取器）；引擎只调用 read，undefined 表示不可用。 */
export interface RuleManifestCheck {
  read(moduleId: string): boolean | undefined
}

export interface SoulReminderFact { count: number; pendingVersion: string; epoch: number; due: boolean }
export interface RuleSoulReminder { read(moduleId: string, agent: unknown): SoulReminderFact | undefined }

/** 判定上报载荷；仅覆盖插件依赖面（宿主按 `RuleOutcomeReport` 消费它）。 */
export interface RuleOutcomeReport {
  moduleId?: string
  ruleId: string
  channel: string
  outcome: string
  identityOutcome?: 'matched' | 'target-mismatch' | 'condition-miss' | 'condition-unavailable' | 'error'
  definitionRevision?: string
  actionId?: string
  agentId?: string
  reason?: string
}

/** 一次挂载的规则来源；规则对象是 `rule-spec.mjs#compileRules` 的产物。 */
export interface RuleSourceLike {
  moduleId: string
  rules: readonly unknown[]
}

export interface MountRuleSourcesOptions {
  /** 宿主拥有同一公开装配适配器，运行时只提供规则结算。 */
  externalAssembly?: boolean
  persona?: {
    inherited(name: string): PromptSection | undefined
    suspend?(name: string): (() => void) | undefined
  }
  agent?: unknown
  plugin?: string
  warnOnce?: WarnOnce
  variableStore?: RuleVariableStore
  /** 清单 checks 事实；缺省＝manifest 条件恒不可用。 */
  manifestCheck?: RuleManifestCheck
  soulReminder?: RuleSoulReminder
  /** 官方预设兜底；缺省＝没有兜底（预设条件恒不命中）。 */
  standingMountFor?: StandingMountFor
  /** 注入的晋升相位实例对；缺省从协调器或自建池取。 */
  promotion?: PreStepPromotion
  promotionPool?: PromotionPool
  onOutcome?(report: RuleOutcomeReport): void
}

/** 所有规则来源的唯一装配入口；返回 disposer。可归因挂载错误携带 sourceModuleId，原错误保留在 cause。 */
export function mountRuleSources(
  ctx: unknown,
  sources: ReadonlyArray<RuleSourceLike>,
  options?: MountRuleSourcesOptions,
): () => void

/** 同 moduleId 与 rules 引用保持未变来源；候选拒绝时恢复受影响来源的旧贡献。 */
export function createRuleRuntime(ctx: unknown, options?: MountRuleSourcesOptions): {
  replace(sources: ReadonlyArray<RuleSourceLike>): void
  prepareAssembly(context?: { agent?: unknown; signal?: AbortSignal; scope?: unknown }): void
  needsProgramRoot(): boolean
  prepareToolSurface(context: AssembleContext): void
  settleToolSurface(assembly: PromptAssembly, context: AssembleContext): Promise<PromptAssembly>
  settlePresentation(assembly: PromptPresentation, context: AssembleContext): Promise<PromptPresentation>
  dispose(): void
}
