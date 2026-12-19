import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { createAgentCapability } from './agent-capability.ts'
import { partitionSdkDeclarations, SDK_SECTION_NAME } from './sdk-strip.ts'
import type { ToolStep } from './tool-scope.ts'

export const OPTIONAL_SDK_PREFIX = SDK_SECTION_NAME + ':optional:'
type Session = Agent['session']
type Admissions = { end: Session['seq']; names: ReadonlySet<string> }

async function initialSections(session: Session) {
  const events = []
  for (const { seq } of session.surface.systemNodes) {
    const [event] = await session.readEvents(Number(seq) as Session['seq'], (seq + 1) as Session['seq'])
    if (event?.type === 'system/message') events.push(event)
  }
  return events.sort((a, b) => a.seq - b.seq)
}

export function createSdkSections() {
  const admitted = new WeakMap<Session, Admissions>()
  const owners = createAgentCapability(() => {
    const registrations = new Map<string, () => void>()
    return { data: { registrations }, disposers: [() => {
      for (const release of registrations.values()) release()
      registrations.clear()
    }] }
  })

  const committed = async (session: Session) => {
    const end = session.seq
    const prior = admitted.get(session)
    if (prior && prior.end === end) return prior.names
    const names = new Set(prior?.names)
    const events = prior ? await session.readEvents(prior.end, end) : await initialSections(session)
    for (const event of events) {
      if (event.type !== 'system/message') continue
      const { source, content } = event.data.message
      if (source.reset || !source.sections) names.clear()
      for (const section of source.sections ?? []) {
        if (!section.name.startsWith(OPTIONAL_SDK_PREFIX)) continue
        const block = section.state === 'active' ? content[section.contentIndex] : undefined
        if (block?.type === 'text' && block.text) names.add(section.name)
        else names.delete(section.name)
      }
    }
    if (admitted.get(session) === prior) admitted.set(session, { end, names })
    return names
  }

  const prepare = (step: ToolStep) => {
    const { agent } = step
    const names = new Set<string>()
    if (step.toolStep.declarations.some(tool => tool.name === 'run_code')) {
      for (const name of step.unlockedTools ?? []) {
        if (step.catalogComplete ? step.projected?.has(name) : !step.blocksTool?.(name)) names.add(name)
      }
    }
    if (!names.size) {
      owners.release(agent.session)
      return names
    }
    const registrations = owners.sync(agent, 'sdk')!.data.registrations!
    const prompt = agent.ctx.get('systemPrompt')!
    const additions = new Map<string, () => void>()
    try {
      for (const name of names) if (!registrations.has(name)) {
        additions.set(name, prompt.section({ name: OPTIONAL_SDK_PREFIX + name,
          order: prompt.getSectionOrder('TOOLS_SDK'), text: '', interpolate: false }))
      }
    } catch (error) {
      for (const release of additions.values()) release()
      throw error
    }
    for (const [name, release] of registrations) if (!names.has(name)) {
      release()
      registrations.delete(name)
    }
    for (const [name, release] of additions) registrations.set(name, release)
    return names
  }

  const present = async (presentation: PromptPresentation, context: AssembleContext, names: ReadonlySet<string>) => {
    const { session } = context
    if (presentation.sections.some(section => section.complete)) return presentation
    const previous = session && await committed(session)
    const sdk = presentation.sections.find(section => section.name === SDK_SECTION_NAME && !section.retire)
    const slots = presentation.sections.filter(section => section.name.startsWith(OPTIONAL_SDK_PREFIX))
    if (!slots.length && !previous?.size) return presentation
    const visible = new Set(slots.filter(section => !section.retire).map(section => section.name.slice(OPTIONAL_SDK_PREFIX.length)).filter(name => names.has(name)))
    const split = sdk && visible.size ? partitionSdkDeclarations(sdk.text, visible) : undefined
    const sections = presentation.sections.filter(section => !section.name.startsWith(OPTIONAL_SDK_PREFIX))
      .map(section => section === sdk && split ? { ...section, text: split.base } : section)
    if (split && sdk) for (const [name, text] of split.extensions) {
      sections.push({ name: OPTIONAL_SDK_PREFIX + name, order: sdk.order, text, interpolate: false })
    }
    for (const name of previous ?? []) {
      if (split?.extensions.has(name.slice(OPTIONAL_SDK_PREFIX.length))) continue
      sections.push({ name, order: sdk?.order ?? context.agent!.ctx.get('systemPrompt')!.getSectionOrder('TOOLS_SDK'),
        text: `The earlier instructions from ${name} no longer apply.`, interpolate: false, retire: true })
    }
    return { ...presentation, sections }
  }
  return { prepare, present, dispose: owners.releaseAll }
}
