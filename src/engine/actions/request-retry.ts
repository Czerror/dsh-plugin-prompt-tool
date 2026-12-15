import type { Action, BindAction, PromptConfigCompileOptions } from './shared.ts'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { intercept } from '../execution/waterfall.ts'
import { actionFailure, labelOf } from './shared.ts'
import { subjectOf } from '../conditions/subject.ts'
import { loadTemplate } from '../schema.ts'
import { claimRequest, refusalRetryStream } from '../refusal-retry.ts'

export function retryTextOf(action: Action, plugin: string, promptConfigOptions?: PromptConfigCompileOptions) {
  const label = labelOf(action)
  if (action.text !== undefined && typeof action.text !== 'string') throw new TypeError(`${plugin}: ${label}.text must be a string`)
  if (action.templateFile !== undefined && typeof action.templateFile !== 'string') throw new TypeError(`${plugin}: ${label}.templateFile must be a string`)
  if (action.templateFile === undefined) return action.text ?? ''
  const load = typeof promptConfigOptions?.loadTemplate === 'function' ? promptConfigOptions.loadTemplate : loadTemplate
  const template = load(action.templateFile, promptConfigOptions?.templateBaseUrl, promptConfigOptions?.templateModuleRoot)
  const fromTemplate = template && typeof template === 'object' && 'text' in template && typeof template.text === 'string' ? template.text : ''
  return fromTemplate.length > 0 ? fromTemplate : (action.text ?? '')
}

async function* retryThrough(llm: import('@deepseek-ai/cordis').Context['llm'], options: GenerateOptions, retryText: string) {
  const retryOptions: typeof options = { ...options, messages: [...options.messages, { role: 'user', content: [{ type: 'text', text: retryText }] }] }
  claimRequest(retryOptions)
  yield* llm.stream(retryOptions)
}

type Owners = Set<{ label: string }>
const retryTexts = new WeakMap<object, { byText: Map<string, Owners>; publishing: boolean }>()

export function preserveRetryOrder(scope: object) {
  const current = retryTexts.get(scope)
  if (!current || current.publishing) return
  current.publishing = true
  return () => {
    current.publishing = false
    for (const [text, owners] of current.byText) if (!owners.size) current.byText.delete(text)
    if (!current.byText.size) retryTexts.delete(scope)
  }
}

function claimRetryText(scope: object, label: string, text: string, plugin: string, warnOnce: import('../shared.ts').WarnOnce) {
  const current = retryTexts.get(scope) ?? { byText: new Map<string, Owners>(), publishing: false }
  const { byText } = current
  const owners = byText.get(text) ?? new Set<{label: string}>()
  const owner = { label }
  owners.add(owner)
  byText.set(text, owners)
  retryTexts.set(scope, current)
  const firstOwners = () => byText.values().next().value!
  const active = () => firstOwners() === owners && owners.has(owner)
  const [first] = firstOwners()
  if (first && !active()) {
    warnOnce(`${plugin}: request-retry ${label} conflicts with ${first.label} — 保留先到的重试正文，等待冲突来源撤回`)
  }
  const release = () => {
    if (!owners.delete(owner) || owners.size !== 0 || current.publishing) return
    byText.delete(text)
    if (!byText.size) retryTexts.delete(scope)
  }
  return { active, release }
}

export function prepareRequestRetry(action: Action, plugin: string, promptConfigOptions?: PromptConfigCompileOptions): BindAction | undefined {
  const label = labelOf(action)
  const retryText = retryTextOf(action, plugin, promptConfigOptions)
  if (retryText.trim().length === 0) {
    throw new TypeError(`${plugin}: ${label} needs text or a non-empty templateFile — 空重试正文等于没有重试`)
  }
  return (ctx, { on, collect, take, warnOnce }) => {
    const claim = claimRetryText(ctx, label, retryText, plugin, warnOnce)
    collect(claim.release)
    const retry = intercept<[GenerateOptions], AsyncIterable<StreamChunk>>((options) => {
      if (!claim.active() || options?.purpose !== undefined || options?.signal?.aborted) return
      let llm: typeof ctx.llm | undefined, admitted
      try {
        const agent = subjectOf('llm/stream', [options], warnOnce, ctx).agent
        llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
        admitted = typeof llm?.stream === 'function' && take({ agent }) && claimRequest(options)
      } catch (error) {
        warnOnce(`${plugin}: request-retry action ${label} failed: ${actionFailure(error)}`)
      }
      if (admitted) return { after: first => refusalRetryStream({ options, first, warnOnce: (message = '') => warnOnce(message),
        retryStream: () => retryThrough(llm!, options, retryText) }) }
    })
    Object.assign(retry, { available: claim.active })
    collect(on('llm/stream', retry))
  }
}
