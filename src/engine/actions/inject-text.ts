import type { Action, BindAction, PromptConfigCompileOptions } from './shared.ts'
import { applyPromptConfigSources } from '../executor.ts'
import { createPreStepSource, presetSourceId } from '../pre-step-source.mjs'
import { wireLayers } from '../layers.ts'
import { createPromptConfigs } from '../schema.ts'
import { actionExecutionPoint } from './registration.ts'

export function prepareInjectText(action: Action, plugin: string, promptConfigOptions?: PromptConfigCompileOptions): BindAction | undefined {
  const source = action.config
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError(`${plugin}: inject-text requires a config object (与 promptConfigs 同形状的提示词配置)`)
  }
  if (typeof source.layer !== 'string' || source.layer.length === 0) {
    throw new TypeError(`${plugin}: inject-text config.layer is required (九层之一)`)
  }
  actionExecutionPoint(action)
  const config = typeof source.resolve === 'function' ? source : createPromptConfigs([source], promptConfigOptions)[0]!
  return (ctx, { warnOnce, collect, agent }) => {
    if (config.layer === 'pre-step') {
      const options = action.options ?? {}
      const sourceId = typeof options.sourceId === 'string' && options.sourceId.length > 0
        ? options.sourceId
        : presetSourceId(config.id)
      const source = createPreStepSource({
        sourceId,
        ctx,
        configs: [config as import('../pre-step-source.mjs').PreStepConfigLike],
        onOutcome: options.onOutcome,
        promotion: options.promotion,
      })
      collect(applyPromptConfigSources([source], {
        agent,
        ...(options.prepend === undefined ? {} : { prepend: options.prepend }),
        ...(options.layers === undefined ? {} : { layers: options.layers }),
      }))
      return
    }
    collect(wireLayers(ctx, [config], warnOnce, { agent }))
  }
}
