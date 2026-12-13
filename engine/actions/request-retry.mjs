import { labelOf } from './shared.mjs'
import { subjectOf } from '../conditions/subject.mjs'
import { loadTemplate } from '../schema.mjs'
import { claimRequest, refusalRetryStream } from '../refusal-retry.mjs'

export function retryTextOf(action, plugin, promptConfigOptions) {
  const label = labelOf(action)
  if (action.text !== undefined && typeof action.text !== 'string') throw new TypeError(`${plugin}: ${label}.text must be a string`)
  if (action.templateFile !== undefined && typeof action.templateFile !== 'string') throw new TypeError(`${plugin}: ${label}.templateFile must be a string`)
  if (action.templateFile === undefined) return action.text ?? ''
  const load = typeof promptConfigOptions?.loadTemplate === 'function' ? promptConfigOptions.loadTemplate : loadTemplate
  const template = load(action.templateFile, promptConfigOptions?.templateBaseUrl, promptConfigOptions?.templateModuleRoot)
  const fromTemplate = typeof template?.text === 'string' ? template.text : ''
  return fromTemplate.length > 0 ? fromTemplate : (action.text ?? '')
}

async function* retryThrough(llm, options, retryText) {
  const retryOptions = { ...options, messages: [...options.messages, { role: 'user', content: [{ type: 'text', text: retryText }] }] }
  claimRequest(retryOptions)
  yield* llm.stream(retryOptions)
}

const retryTexts = new WeakMap()

function claimRetryText(scope, label, text, plugin, warnOnce) {
  const current = retryTexts.get(scope) ?? new Map()
  const owners = current.get(text) ?? new Set()
  const owner = { label }
  owners.add(owner)
  current.set(text, owners)
  retryTexts.set(scope, current)
  const active = () => current.values().next().value === owners && owners.has(owner)
  if (!active()) {
    const first = current.values().next().value.values().next().value
    warnOnce(`${plugin}: request-retry ${label} conflicts with ${first.label} — 保留先到的重试正文，等待冲突来源撤回`)
  }
  const release = () => {
    if (!owners.delete(owner) || owners.size !== 0) return
    current.delete(text)
    if (current.size === 0) retryTexts.delete(scope)
  }
  return { active, release }
}

export function prepareRequestRetry(action, plugin, promptConfigOptions) {
  const label = labelOf(action)
  const retryText = retryTextOf(action, plugin, promptConfigOptions)
  if (retryText.trim().length === 0) {
    throw new TypeError(`${plugin}: ${label} needs text or a non-empty templateFile — 空重试正文等于没有重试`)
  }
  return (ctx, { on, collect, take, warnOnce }) => {
    const claim = claimRetryText(ctx, label, retryText, plugin, warnOnce)
    collect(claim.release)
    const retry = (options, next) => {
      if (!claim.active() || options?.purpose !== undefined || options?.signal?.aborted) return next()
      let llm, admitted
      try {
        const agent = subjectOf('llm/stream', [options], warnOnce, ctx).agent
        llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
        admitted = typeof llm?.stream === 'function' && take({ agent }) && claimRequest(options)
      } catch (error) {
        warnOnce(`${plugin}: request-retry action ${label} failed: ${String(error?.message ?? error)}`)
      }
      const first = next()
      return admitted ? refusalRetryStream({ options, first, warnOnce,
        retryStream: () => retryThrough(llm, options, retryText) }) : first
    }
    retry.available = claim.active
    collect(on('llm/stream', retry))
  }
}
