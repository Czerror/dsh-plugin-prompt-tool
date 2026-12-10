import { toolServiceName } from './service-names.mjs'

export const name = 'module-variable-tools'

export function apply(ctx) {
  ctx.inject([toolServiceName('module-variable-tools')], scopeCtx => {
    scopeCtx.effect(() => scopeCtx.get(toolServiceName('module-variable-tools')).mount(scopeCtx), name + ': mount')
  })
}
