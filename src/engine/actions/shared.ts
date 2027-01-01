import { canonicalToolName } from '../../shared/capabilities/catalog.ts'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WarnOnce } from '../shared.ts'
import type { PromptConfig } from '../compile/prompt-config.ts'
import type { PromptConfigCompileOptions } from '../compile/rule-definition.ts'
import { stringList, type ConfigField } from '../fields.ts'

export interface Action extends Record<string, unknown> {
  kind: string
  id: string
  maxPerTurn?: number
  config?: PromptConfig
  options?: {
    sourceId?: string
    onOutcome?: import('../pre-step-source.ts').PreStepOutcomeSink
    promotion?: import('../pre-step-source.ts').PreStepPromotion
    prepend?: boolean
    layers?: string[]
  }
  replace?: boolean
  decision?: string
  mode?: string
  action?: string
  fileIds?: string[]
  audience?: string
  instructionHint?: string
  patch?: Record<string, unknown>
  unset?: Record<string, unknown>
  match?: (...args: unknown[]) => boolean
}
export type Channel = 'agent/pre-step' | 'agent/request' | 'agent/request-finish' | 'agent/inbox/inserted'
  | 'tools/pre-execute' | 'tools/post-execute' | 'tools/result' | 'tools/ptc-dispatch-log' | 'ptc-runtime/state-lost'
  | 'llm/stream' | 'system-prompt/assemble'
type Evidence = WeakMap<object, { key: string; text: string }>
type Extra = [frame?: unknown, replacements?: { sections: Evidence; contexts: Evidence }, observe?: (state: string, reason?: string) => void]
export type Handler<K extends Channel> = (...args: [...Parameters<Events[K]>, ...Extra]) => unknown
export type BindChannel = <K extends Channel>(event: K, callback: Handler<K>, options?: { prepend?: boolean }) => () => void
export interface Miss { args: readonly unknown[]; subject?: { agent?: Agent } }
export type BindAction = (ctx: Context, options: {
  warnOnce: WarnOnce
  on: BindChannel
  collect(dispose: unknown): void
  onMiss(callback: (frame: Miss) => void): void
  take(subject: unknown): boolean
  standalone: boolean
  agent?: Agent
}) => void
export type { PromptConfigCompileOptions }

export function actionFailure(error: unknown) {
  return String(error && typeof error === 'object' && 'message' in error ? error.message ?? error : error)
}

export const RUN_CODE = 'run_code'

export const NAME_LIST = stringList({ as: 'set', dedupe: true, allowEmpty: true }) as ConfigField<Set<string> | undefined>

export const labelOf = (action: Action) => (typeof action?.id === 'string' && action.id.length > 0 ? action.id : String(action?.kind ?? 'action'))

export function createMask(source: Action, label: string, plugin: string, allowExtra?: ReadonlySet<string>) {
  function toolNames(field: 'allow' | 'deny') {
    const names = NAME_LIST.parse(source?.[field], plugin, `${label}.${field}`)
    return names && new Set(Array.from(names, canonicalToolName))
  }
  const allow = toolNames('allow')
  const deny = toolNames('deny')
  if (allow === undefined && deny === undefined && allowExtra === undefined) {
    throw new TypeError(`${plugin}: ${label} needs allow and/or deny — 空名单无法表达「剔哪些工具」`)
  }
  if (deny?.has(RUN_CODE)) {
    throw new TypeError(`${plugin}: ${label}.deny must not name the reserved ${RUN_CODE} transport — it is the only callable entry of the PTC presentation`)
  }
  return {
    allow,
    deny,
    allowExtra,
    requireMatch: source?.requireMatch === true,
    blocks: (toolName: string, extra = allowExtra) => {
      if (typeof toolName !== 'string' || toolName.length === 0) return false
      if (toolName === RUN_CODE) return false
      if (deny !== undefined && deny.has(toolName)) return true
      if (extra?.has(toolName) === true) return false
      return (allow !== undefined || allowExtra !== undefined) && allow?.has(toolName) !== true
    },
  }
}

export function toolSurfacePlan(mask: ReturnType<typeof createMask>, available: ReadonlySet<string>) {
  const required = mask.requireMatch
    ? [...new Set(mask.allow ?? [])].filter((name) => name !== RUN_CODE && !mask.blocks(name))
    : []
  const missing = required.filter((name) => !available.has(name))
  return { failOpen: required.length > 0 && missing.length === required.length, missing }
}

export function requireString(value: unknown, label: string, plugin: string) {
  if (typeof value !== 'string') throw new TypeError(`${plugin}: ${label} must be a string`)
  return value
}
