import { historyEvents } from './history.ts'
import { evaluateTemplate } from './template-evaluation.ts'
import { interpolateVariables, stripUnresolvedRefs } from './interpolate.ts'

import type { PromptConfig, VariableAdapter, VariableContext, VariableSnapshot, CommitResult } from './compile/prompt-config.ts'
import type { WarnOnce } from './shared.ts'

export type { VariableAdapter as TemplateVariableStore }
export type TemplateConfig = Pick<PromptConfig, 'id' | 'ruleId' | 'texts' | 'moduleId' | 'variableStore'> & { variables?: Record<string, string> }
interface TemplateOptions {
  variableStore?: VariableAdapter
  enabled?: boolean
  warn?: WarnOnce
  preview?: boolean | ((writes: boolean, reads: boolean, assertCurrent: VariableSnapshot['assertCurrent']) => void)
  samples?: Map<string, string>
  checkDelivery?: (text: string) => void
}
interface Entry {
  samples?: Map<string, string>
  text?: string
  inFlight?: Promise<Entry & { text: string }>
  assertCurrent?: VariableSnapshot['assertCurrent']
  pending?: boolean
}
interface ExecutionFrame { execution: string; cards: Map<string, Entry> }
type Resolved = (Entry & { text: string }) | CommitResult

const frames = new WeakMap<object, ExecutionFrame>()
const MAX_CARDS = 4096

export function templateExecutionKey(agent?: VariableContext['agent'], signal?: AbortSignal) {
  if (agent?.status !== 'running' || !signal || signal.aborted) return undefined
  const events = historyEvents(agent.session)
  const turn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (turn?.type !== 'turn/start' || !Number.isSafeInteger(turn.seq)) return undefined
  const step = events.findLast(event => event.type === 'step/start' || event.type === 'step/end')
  if (step?.type === 'step/start' && step.seq > turn.seq) return undefined
  return `${turn.seq}:${step?.seq ?? -1}`
}

function templateCard(config: TemplateConfig, { agent, signal }: VariableContext, options: TemplateOptions) {
  const identity = JSON.stringify([config.moduleId, config.ruleId, config.id])
  const execution = options.preview === true || options.enabled === false ? undefined : templateExecutionKey(agent, signal)
  if (!agent || execution === undefined) return { identity, frame: undefined }
  let frame = frames.get(agent)
  if (frame?.execution !== execution) {
    frame = options.preview ? undefined : { execution, cards: new Map() }
    if (frame) frames.set(agent, frame)
  }
  return { identity, frame }
}

function* templateExecution(
  config: TemplateConfig, context: VariableContext, options: TemplateOptions,
  { frame, identity }: ReturnType<typeof templateCard>, asynchronous = false,
): Generator<Promise<Resolved>, string, Resolved> {
  const { variableStore = config.variableStore, enabled = true, warn = () => {}, preview = false, samples: initialSamples, checkDelivery } = options
  const text = config.texts.join('\n\n'), agent = context.agent, signal = context.signal
  signal?.throwIfAborted()
  const disabledText = () => stripUnresolvedRefs(interpolateVariables(text, {}, agent?.session, { ctx: agent?.ctx, sourceId: config.id })).text
  if (!enabled) return disabledText()
  const previous = frame?.cards.get(identity)
  const publish = (entry: Entry) => {
    if (!entry.pending) return
    try {
      if (!variableStore?.publish) throw new Error('Variable publication adapter unavailable')
      variableStore.publish(config.moduleId!)
      entry.pending = false
    } catch (error) { warn(`Template ${config.id}: variables saved; publication pending: ${error instanceof Error ? error.message : String(error)}`) }
  }
  if (previous?.inFlight || previous?.text !== undefined) {
    const entry = previous.inFlight ? (yield previous.inFlight) as Entry & { text: string } : previous
    signal?.throwIfAborted()
    if (variableStore?.read(config.moduleId!, context).enabled === false) return disabledText()
    entry.assertCurrent?.(context)
    if (typeof preview === 'function') preview(false, false, entry.assertCurrent)
    else publish(entry)
    return entry.text!
  }
  if (!previous && frame && frame.cards.size >= MAX_CARDS) throw new RangeError('Template execution card limit exceeded')
  const samples = previous?.samples ?? initialSamples ?? new Map()
  if (!previous && !preview) frame?.cards.set(identity, { samples })
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot: VariableSnapshot = variableStore?.read(config.moduleId!, context) ?? { module: config.variables ?? {}, global: {}, revisions: {} }
    if (snapshot.enabled === false) return disabledText()
    const result = evaluateTemplate(text, { module: snapshot.module, moduleRefs: snapshot.moduleRefs, global: snapshot.global, sessionVariables: snapshot.session,
      readRuntime: key => variableStore?.readRuntime?.(config.moduleId!, key, context), ctx: agent?.ctx, session: agent?.session,
      sourceId: `${config.moduleId ?? ''}:${config.id}`, readOnly: !frame && !preview, samples })
    const entry = { text: stripUnresolvedRefs(result.text).text, pending: false, assertCurrent: snapshot.assertCurrent }
    if (typeof preview === 'function') {
      preview(!!result.changes, result.reads.length > 0, snapshot.assertCurrent)
      return entry.text
    }
    if (result.changes?.scope === 'session' && (!asynchronous || preview)) throw new TypeError('Session template writes require an asynchronous rule or tool')
    checkDelivery?.(entry.text)
    if (result.changes && !preview) {
      if (!variableStore?.commit) throw new Error('Persistent template writes require a variable adapter')
      signal?.throwIfAborted()
      const domains = new Set([...result.reads, result.changes.scope])
      const expectedRevisions = Object.fromEntries([...domains].map(domain => [domain, snapshot.revisions[domain]]))
      if (snapshot.revisions.settings !== undefined) expectedRevisions.settings = snapshot.revisions.settings
      try {
        let saved = variableStore.commit(config.moduleId!, { scope: result.changes.scope, changes: result.changes.values, expectedRevisions }, context)
        if ('then' in saved) {
          if (!asynchronous) throw new TypeError('Synchronous template commit returned a Promise')
          saved = (yield saved) as CommitResult
        }
        entry.pending = saved.publicationPending === true
      } catch (error) {
        if (error && typeof error === 'object' && 'persisted' in error && error.persisted === true) entry.pending = true
        else if (error && typeof error === 'object' && 'status' in error && error.status === 409 && attempt < 2) { snapshot.assertCurrent?.(context); continue }
        else throw error
      }
    }
    if (result.changes) frame?.cards.set(identity, entry)
    if (entry.pending) warn(`Template ${config.id}: variables saved; publication pending`)
    signal?.throwIfAborted()
    if (variableStore?.read(config.moduleId!, context).enabled === false) return disabledText()
    entry.assertCurrent?.(context)
    return entry.text
  }
  throw new Error('Template variable commit conflict')
}

export function renderTemplate(config: TemplateConfig, context: VariableContext = {}, options: TemplateOptions = {}) {
  const execution = templateExecution(config, context, options, templateCard(config, context, options))
  const result = execution.next()
  if (!result.done) throw new TypeError('Template execution is already awaiting an asynchronous commit')
  return result.value
}

export function renderTemplateAsync(config: TemplateConfig, context: VariableContext = {}, options: TemplateOptions = {}) {
  const card = templateCard(config, context, options)
  const { frame, identity } = card
  const execution = templateExecution(config, context, options, card, true)
  let result
  try { result = execution.next() } catch (error) { return Promise.reject(error) }
  if (result.done) return Promise.resolve(result.value)
  if (frame?.cards.get(identity)?.inFlight) return drive(result)
  const inFlight = drive(result).then(text => {
    const saved = frame?.cards.get(identity)
    return saved?.text === undefined ? { text, pending: false } : { ...saved, text }
  })
  const pending = { inFlight }
  frame?.cards.set(identity, pending)
  inFlight.catch(() => { if (frame?.cards.get(identity) === pending) frame.cards.delete(identity) })
  return inFlight.then(entry => entry.text)

  async function drive(step: IteratorResult<Promise<Resolved>, string>): Promise<string> {
    while (!step.done) {
      let value
      try { value = await step.value }
      catch (error) { step = execution.throw(error); continue }
      step = execution.next(value)
    }
    return step.value
  }
}
