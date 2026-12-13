import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import SystemPrompt, { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { scopeChainOf, scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type { PersonaCapture } from '../persona-registration.ts'

export function inheritedPersona(ctx: Context, capture: PersonaCapture | undefined, warn: (error: unknown) => void) {
  let personaPlugin: Plugin | undefined
  let personaKnowledge: Promise<void> | undefined
  const readPersonaKnowledge = (): Promise<void> => {
    personaKnowledge = personaKnowledge ?? Promise.resolve().then(async () => {
      const loader = ctx.get('loader') as { import(name: string): unknown | Promise<unknown>, unwrapExports(value: unknown): Plugin } | undefined
      if (loader === undefined) return
      const plugin = loader.unwrapExports(await loader.import('@deepseek-ai/dsh-persona'))
      if (!ctx.registry.resolve(plugin)) throw new Error('官方 Persona 导出无有效入口')
      personaPlugin = plugin
    }).catch((error: unknown) => { warn(error) })
    return personaKnowledge
  }
  const liveFiber = (fiber: Fiber): boolean => fiber.uid !== null && fiber.state === 2
  const officialAt = (scope: ScopeKey): Fiber | undefined => {
    const fibers = [...(personaPlugin ? ctx.registry.get(personaPlugin)?.fibers ?? [] : [])].filter(fiber => liveFiber(fiber) && scopeOf(fiber.ctx) === scope)
    if (fibers.length > 1) throw new Error('同作用域存在多个官方人设实例，拒绝猜测所有者')
    return fibers[0]
  }
  const volatileText = (fiber: Fiber, field: string): string => {
    const effective = (fiber as { effectiveConfig?: Record<string, unknown> }).effectiveConfig
    const value = effective?.[field] ?? (fiber.config as Record<string, unknown> | undefined)?.[field]
    if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as { get?: unknown }).get === 'function') {
      return String((value as { get(): unknown }).get() ?? '')
    }
    return String(value ?? '')
  }
  const sectionFromConfig = (fiber: Fiber, name: string, root = false): PromptSection => {
    const prefix = name === PERSONA_PREFIX_SECTION
    const field = root ? prefix ? 'personaPrefix' : 'personaSuffix' : prefix ? 'prefix' : 'suffix'
    const prompt = fiber.ctx.get('systemPrompt')
    if (prompt === undefined) throw new Error('官方人设需要 systemPrompt 服务')
    return { name, text: root ? () => volatileText(fiber, field) : String(fiber.config?.[field] ?? ''), order: prompt.getSectionOrder(prefix ? 'DEPLOYMENT_PERSONA_PREFIX' : 'DEPLOYMENT_PERSONA_SUFFIX'),
      ...(!root && prefix && fiber.config?.complete === true ? { complete: true } : {}) }
  }
  const inheritedSection = (scope: ScopeKey, name: string): PromptSection | undefined => {
    const captured = capture?.records(scope).find(record => record.name === name)
    if (captured !== undefined) return captured.section
    for (const parent of [...scopeChainOf(scope).slice(1), undefined]) {
      const fiber = parent === undefined
        ? [...(ctx.registry.get(SystemPrompt)?.fibers ?? [])].find(item => liveFiber(item) && scopeOf(item.ctx) === undefined)
        : officialAt(parent)
      if (fiber !== undefined) return sectionFromConfig(fiber, name, parent === undefined)
    }
    return undefined
  }
  return { initialize: readPersonaKnowledge, section: inheritedSection }
}
