import type { VariableContext, VariableAdapter } from '../compile/prompt-config.ts'
import type { WarnOnce } from '../shared.ts'
import type { Action } from './shared.ts'
import type { PromptPresentation, PromptSection } from '@deepseek-ai/dsh-system-prompt'
import type { RuleOutcomeReport } from '../rule-runtime.ts'
import { renderTemplate } from '../template-frame.ts'

export interface PersonaEntry {
  id: string
  sourceModuleId: string
  action: Action & { prefix?: string; suffix?: string; complete?: boolean; includeRuntimeContext?: boolean; stripDefaultIdentity?: keyof typeof IDENTITIES; retiredFields?: string[] }
  rule: { id: string; definitionRevision?: string; variables?: Record<string, string>; variablesEnabled?: boolean }
}
type Section = PromptPresentation['sections'][number]

export const PERSONA_PREFIX = 'deployment:persona-prefix'
const PERSONA_SUFFIX = 'deployment:persona-suffix'
const IDENTITIES = { preset: [PERSONA_PREFIX, 'You are a coding agent powered by the {{model}} model.'],
  harness: ['harness:identity', 'You are an AI agent powered by DeepSeek Harness.'] } as const

export function validatePersonaAction(action: Action) {
  if (action.stripDefaultIdentity !== undefined && (typeof action.stripDefaultIdentity !== 'string' || !Object.hasOwn(IDENTITIES, action.stripDefaultIdentity))) throw new TypeError('persona.stripDefaultIdentity must be preset or harness')
  if (action.audience !== undefined && !['main', 'subagent'].includes(action.audience)) throw new TypeError('persona.audience must be main or subagent')
  for (const field of ['prefix', 'suffix'] as const) {
    if (action[field] === undefined) continue
    if (typeof action[field] !== 'string') throw new TypeError(`persona.${field} must be string`)
    if (new TextEncoder().encode(action[field]).byteLength > 1024 * 1024) throw new RangeError(`persona.${field} exceeds 1 MiB`)
  }
  for (const field of ['complete', 'includeRuntimeContext'] as const) {
    if (action[field] !== undefined && typeof action[field] !== 'boolean') throw new TypeError(`persona.${field} must be boolean`)
  }
  if (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') throw new TypeError('persona is prepared before assemble; waterfallPosition is not supported')
}

export function planPersonaActions(entries: PersonaEntry[], context: VariableContext, prompt: { getSectionOrder(position: string): number }, adapter: { inherited?(name: string): PromptSection | undefined } | undefined, variableStore: VariableAdapter | undefined, warn: WarnOnce, preview = false) {
  const flags: Record<string, boolean> = {}
  for (const { action } of entries) for (const field of ['complete', 'includeRuntimeContext'] as const) {
    const value = action[field]
    if (value === undefined) continue
    if (flags[field] !== undefined && flags[field] !== value) throw new TypeError(`persona ${field} conflict`)
    flags[field] = value
  }
  const sections = []
  for (const [name, field, position] of [[PERSONA_PREFIX, 'prefix', 'DEPLOYMENT_PERSONA_PREFIX'], [PERSONA_SUFFIX, 'suffix', 'DEPLOYMENT_PERSONA_SUFFIX']] as const) {
    const declared = entries.filter(entry => entry.action[field] !== undefined)
    const complete = field === 'prefix' ? flags.complete : undefined
    if (declared.length === 0 && complete === undefined) continue
    const base = adapter?.inherited?.(name)
    let text
    try {
      text = declared.length === 0 ? base?.text ?? '' : declared.map(entry => renderTemplate({
        sourceModuleId: entry.sourceModuleId, ruleId: entry.rule.id, id: `${entry.id}:${field}`,
        texts: [entry.action[field]!], variables: entry.rule.variables,
      }, context, { variableStore, enabled: entry.rule.variablesEnabled !== false, warn, preview })).filter(text => text.length > 0).join('\n\n')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'template-fact-unavailable') return { sections: [], suppressRuntimeContext: false }
      throw error
    }
    sections.push({ name, order: base?.order ?? prompt.getSectionOrder(position), text,
      ...(complete ?? base?.complete) === true ? { complete: true } : {},
      ...base?.interpolate === undefined ? {} : { interpolate: base.interpolate },
    })
  }
  return { sections, suppressRuntimeContext: flags.includeRuntimeContext === false,
    customPrefix: entries.some(entry => entry.action.prefix !== undefined),
    identityEntries: entries.filter(entry => entry.action.stripDefaultIdentity !== undefined) }
}

export function stripPersonaIdentity(assembly: PromptPresentation, plan: ReturnType<typeof planPersonaActions> | undefined, report: ((event: RuleOutcomeReport) => void) | undefined, agentId?: string) {
  let result = assembly
  for (const entry of plan?.identityEntries ?? []) {
    const target = entry.action.stripDefaultIdentity!
    const [name, identity] = IDENTITIES[target]
    const section = assembly.sections.find(value => value.name === name)
    const matched = !(target === 'preset' && plan!.customPrefix) && typeof section?.text === 'string' && (target === 'preset'
      ? section.text.startsWith(identity) && /^(?:\s|$)/.test(section.text.slice(identity.length)) : section.text === identity)
    try { report?.({ moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: `persona:identity:${target}`, outcome: 'hit',
      identityOutcome: matched ? 'matched' : 'target-mismatch', definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId }) } catch {}
    if (matched) {
      const transform = (value: Section) => value?.name === name ? { ...value, text: section!.text.slice(identity.length) } : value
      result = { ...result, sections: result.sections.map(transform) }
    }
  }
  return result
}
