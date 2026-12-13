import { createPlaceholderResolver } from '../fillers.ts'

import type { PromptConfig, PromptResolver } from '../compile/prompt-config.ts'

const name = 'prompt-config-engine'

export function bindResolver(config: PromptConfig, strategyDir?: string): PromptResolver {
  switch (config.strategy) {
    case 'placeholder': return createPlaceholderResolver(config)
    case 'guide-auto':
    case 'custom-fallback':
    case 'first-turn-anchor':
    case 'anchor-notice':
      throw new TypeError(`${name}: retired strategy ${config.strategy}; use rule conditions and static content`)
    case 'context-activation':
      return ({ contextActivationSelected }) => contextActivationSelected === true ? { text: config.texts.join('\n\n') } : null
    case 'static': {
      const texts = config.texts
      const patch = config.templatePatch ?? {}
      return () => {
        if (texts.length > 0) return { ...patch, content: texts.map((item) => ({ type: 'text', text: item })) }
        return null
      }
    }
    default: {
      if (typeof strategyDir !== 'string' || strategyDir.length === 0) {
        throw new TypeError(`${name}: unknown config strategy ${JSON.stringify(config.strategy)}`)
      }
      const moduleUrl = new URL(`${config.strategy}.mjs`, strategyDir.endsWith('/') ? strategyDir : `${strategyDir}/`)
      type Factory = (config: PromptConfig) => PromptResolver
      let loaded: { createResolver?: Factory; default?: Factory } | undefined
      return async (args) => {
        if (loaded === undefined) {
          loaded = await import(moduleUrl.href) as NonNullable<typeof loaded>
        }
        const make = typeof loaded.createResolver === 'function'
          ? loaded.createResolver
          : typeof loaded.default === 'function'
            ? loaded.default
            : undefined
        if (typeof make !== 'function') {
          throw new TypeError(`${name}: strategy module ${moduleUrl.href} must export createResolver(config)`)
        }
        return make(config)(args)
      }
    }
  }
}
