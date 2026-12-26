import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentStartOptions, CreateAgentOptions, ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'

const PERSONA_SECTION_NAMES = [PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION] as const

interface CapturedSection {
  name: string
  section: PromptSection
  off: () => void
  suspend(): (() => void) | undefined
}
export interface PersonaCapture {
  records(scope: ScopeKey): readonly CapturedSection[]
  dispose(): void
}

export function installPersonaCapture(ctx: Context): PersonaCapture {
  const records = new WeakMap<ScopeKey, CapturedSection[]>()
  const pending = new Set<ScopeKey>()
  let active = true
  const isPersonaSection = (name: string): boolean => (PERSONA_SECTION_NAMES as readonly string[]).includes(name)
  const stopPrompt = ctx.on('internal/get', (caller, name, _error, next) => {
    const service = next()
    const scope = scopeOf(caller)
    if (!active || name !== 'systemPrompt' || scope === undefined || !pending.has(scope)) return service
    return new Proxy(service, {
      get(target, property, receiver) {
        const method = Reflect.get(target, property, receiver)
        if (property !== 'section') return method
        return (section: PromptSection) => {
          if (!active || !isPersonaSection(section.name)) return Reflect.apply(method, target, [section])
          let registered = Reflect.apply(method, target, [section]) as (() => void) | undefined
          let live = true
          const off = caller.effect(() => () => {
            live = false; registered?.(); registered = undefined
            const list = records.get(scope)
            if (list !== undefined) records.set(scope, list.filter(item => item !== captured))
          }, 'prompt-tool captured persona owner')
          const captured: CapturedSection = { name: section.name, section, off, suspend: () => {
            if (!live || registered === undefined) return undefined
            registered(); registered = undefined
            let suspended = true
            return () => {
              if (!suspended || !live) return
              registered = Reflect.apply(method, target, [section]) as () => void
              suspended = false
            }
          } }
          const list = records.get(scope)
          if (list === undefined) records.set(scope, [captured])
          else list.push(captured)
          return off
        }
      },
    })
  }, { global: true })
  const stopAgents = ctx.on('internal/get', (_caller, name, _error, next) => {
    const service = next()
    if (!active || name !== 'agents') return service
    return new Proxy(service, {
      get(target, property, receiver) {
        const method = Reflect.get(target, property, receiver)
        if (property !== 'create' && property !== 'resume' && property !== 'createFromData') return method
        const wrapOptions = (options: AgentStartOptions = {}) => new Proxy<AgentStartOptions>({}, {
          has: (_, key) => key in options,
          get(_, key) {
            if (key !== 'setup') return Reflect.get(options, key)
            const setup = options.setup
            return async (agentCtx: Context, agent: Agent) => {
              const scope = scopeOf(agentCtx)
              if (scope === undefined) return setup?.(agentCtx, agent)
              pending.add(scope)
              try { return await setup?.(agentCtx, agent) } finally { pending.delete(scope) }
            }
          },
        })
        if (property === 'createFromData') {
          return (data: SessionData, options?: AgentStartOptions) =>
            Reflect.apply(method, target, [data, wrapOptions(options)])
        }
        return (options?: CreateAgentOptions | ResumeAgentOptions) => Reflect.apply(method, target, [wrapOptions(options)])
      },
    })
  }, { global: true })
  return {
    records: scope => records.get(scope) ?? [],
    dispose: () => { active = false; pending.clear(); stopPrompt(); stopAgents() },
  }
}
