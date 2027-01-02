import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { symbols } from '@deepseek-ai/cordis'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import { z } from 'zod'
import { cordisRoot, createWarnOnce, getService } from './shared.ts'
import { resolveDshHome, resolveRealWithin } from './path-safety.ts'

import type { Context } from '@deepseek-ai/cordis'
import type { SystemMessage } from '@deepseek-ai/dsh-llm'
import type { SessionStateHandle, SessionStateRegistration, SessionStateRegistrationResult } from '@deepseek-ai/dsh-session-data'
import type { AssembleContext, AssembledSection, PromptAssembly, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { WarnOnce } from './shared.ts'

type Session = NonNullable<AssembleContext['session']>
function sectionText(message: SystemMessage, index: number) {
  const block = message.content[index]
  if (block?.type !== 'text') throw new TypeError('system section must reference a text block')
  return block.text
}

type Entry = Pick<AssembledSection, 'name' | 'order'> & { body?: string; messageId?: string }
type Authors = Map<string, Entry & { body: string; delivered: string }>
type Records = Map<string, Map<string, string> | undefined>
type Owner = { scope: ReturnType<typeof scopeOf>; names(): string[]; standalone: boolean }
type Section = AssembledSection & { [added]?: { name: string; identity?: string; group?: string; originalText: string; body: string } }
type Presentation = PromptPresentation & { [filteredSections]?: Entry[] }
type Bodies = [string, string][]

const prefix = 'prompt-tool:section-add:'
const injectedPrefix = 'prompt-tool:section:'
const explicitPrefix = prefix + 'id:'
const maxPendingAdmissions = 32
const added = Symbol('added section')
const sectionPresentations = new WeakMap<object, ReturnType<typeof createRootSectionPresentation>>()
const admissionServices = new WeakMap<object, Context['systemPrompt']['assemble']>()
const admissionRoots = new WeakMap<object, boolean>()
const presentationAuthors = new AsyncLocalStorage<Authors>()
export const filteredSections = Symbol('filtered sections')
export const sectionPreview = Symbol('system section preview')
const beforeEdits = new WeakMap<AssembleContext, Section[]>()
const fingerprint = (text: string) => createHash('sha256').update(text.trim()).digest('base64url')
const encode = (values: readonly unknown[]) => Buffer.from(JSON.stringify(values)).toString('base64url')
const compareName = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const compareSection = (a: Entry, b: Entry) => a.order - b.order || compareName(a.name, b.name)
const sourceBodies = z.array(z.tuple([z.string(), z.string().regex(/^[\w-]{43}$/)]))
const maxRecordBytes = 1024 * 1024

function sectionRecord(messageId: string, mkdir = false) {
  const home = resolveDshHome()
  const storage = resolveRealWithin(join(home, '.prompt-tool'), [home], 'system section storage')
  if (mkdir) mkdirSync(storage, { recursive: true })
  const directory = resolveRealWithin(join(storage, 'section-admissions'), [storage], 'system section storage')
  if (mkdir) mkdirSync(directory, { recursive: true })
  return resolveRealWithin(join(directory, fingerprint(messageId) + '.json'), [directory], 'system section record')
}

function readSectionRecord(messageId: string, warnOnce: WarnOnce) {
  try {
    const file = sectionRecord(messageId)
    const descriptor = openSync(file, 'r')
    try {
      const { size } = fstatSync(descriptor)
      if (size > maxRecordBytes) throw new Error('record exceeds size limit')
      const buffer = Buffer.alloc(size)
      let offset = 0
      while (offset < size) {
        const count = readSync(descriptor, buffer, offset, size - offset, offset)
        if (count === 0) throw new Error('incomplete record')
        offset += count
      }
      return new Map(sourceBodies.parse(JSON.parse(buffer.toString('utf8'))))
    } finally { closeSync(descriptor) }
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) warnOnce('prompt-tool: could not read section identity record; matching uses committed section text')
  }
}

function writeSectionRecord(messageId: string, bodies: Bodies) {
  const file = sectionRecord(messageId, true)
  const content = JSON.stringify(bodies)
  if (Buffer.byteLength(content) > maxRecordBytes) throw new Error('section identity record exceeds size limit')
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

function bindAdmissionTracking(ctx: Context) {
  const root = (cordisRoot(ctx) ?? ctx) as Context
  if (admissionRoots.has(root) || typeof root.inject !== 'function') return
  const pending = new WeakMap<Session, Map<string, Bodies>>()
  const off = root.on('session/event', (session, event) => {
    if (event.type !== 'system/message') return
    const message = event.data.message
    const writes = pending.get(session)
    const bodies = writes?.get(message.id)
    if (writes === undefined || bodies === undefined) return
    writes.delete(message.id)
    try { writeSectionRecord(message.id, bodies) }
    catch (error) { root.logger?.warn(`prompt-tool: system section identity record unavailable: ${String(error instanceof Error ? error.message : error)}`) }
  }, { global: true })
  const dependency = root.inject(['systemPrompt'], child => {
    const service = (child.systemPrompt as typeof child.systemPrompt & { [key: symbol]: typeof child.systemPrompt | undefined })[symbols.original] ?? child.systemPrompt
    if (admissionServices.has(service)) return
    const original = service.assemble
    let active = true
    const assemble = async function (this: typeof service, context: AssembleContext = {}): Promise<PromptAssembly> {
      const session = context.session
      if (!active || session === undefined) return Reflect.apply(original, this, [context])
      const authors: Authors = new Map()
      const result: PromptAssembly = await presentationAuthors.run(authors, () => Reflect.apply(original, this, [context]))
      if (authors.size === 0) return result
      return { ...result, systemUpdates(retry) {
        const updates = result.systemUpdates(retry)
        let writes: Map<string, Bodies> | undefined
        for (const { message } of updates) {
          const bodies: Bodies = []
          for (const section of message.source.sections ?? []) {
            const author = authors.get(section.name)
            if (author === undefined || section.state !== 'active') continue
            const text = sectionText(message, section.contentIndex)
            if (text.length > 0 && author.body !== fingerprint(text)) bodies.push([section.name, author.body])
          }
          if (bodies.length > 0) (writes ??= new Map()).set(message.id, bodies)
        }
        if (writes !== undefined) {
          let queued = pending.get(session)
          if (queued === undefined) pending.set(session, queued = new Map())
          for (const [id, bodies] of writes) queued.set(id, bodies)
          while (queued.size > Math.max(maxPendingAdmissions, writes.size)) queued.delete(queued.keys().next().value!)
        }
        return updates
      } }
    }
    service.assemble = assemble
    admissionServices.set(service, assemble)
    return () => {
      active = false
      if (service.assemble === assemble) service.assemble = original
      admissionServices.delete(service)
    }
  })
  admissionRoots.set(root, true)
  root.effect(() => () => { off(); void dependency.dispose(); admissionRoots.delete(root) }, 'prompt-tool section admissions')
}

export const authorSectionName = (section: Section) => section?.[added]?.name ?? section?.name
export const isAddedSection = (section: Section) => section?.[added] !== undefined

export function lastSystemSections(ctx: Context, session: Session) {
  return sectionPresentations.get(cordisRoot(ctx) ?? ctx)?.recent(session)
}

export function rememberSectionInputs(context: AssembleContext, sections: Section[]) {
  if (context?.session && !beforeEdits.has(context)) beforeEdits.set(context, sections)
}

function sectionSources(registered: Section[], input: Section[] | undefined, assembled: Section[]) {
  const sources = new Map<string, string | undefined>()
  let remaining = 512 * 1024
  function collect(entries: Section[]) {
    for (const section of entries) {
      if (!section || section.retire) continue
      const name = authorSectionName(section)
      const text = section[added]?.originalText ?? section.text
      if (typeof name !== 'string' || typeof text !== 'string' || sources.has(name)) continue
      if (name.length > remaining) continue
      remaining -= name.length
      // 原文过长时只保留名称，不能再用替换后的短文本填充原文。
      const original = text.length <= remaining ? text : undefined
      remaining -= original?.length ?? 0
      sources.set(name, original)
    }
  }
  collect(registered)
  if (input && input !== registered && input !== assembled) collect(input)
  if (assembled !== registered) collect(assembled)
  return sources
}

export function addedSection(entry: AssembledSection & {id?: string}, owner: readonly unknown[]) {
  const identity = entry.id === undefined ? undefined : explicitPrefix + encode([...owner, entry.id])
  const group = identity === undefined ? prefix + 'auto:' + encode([...owner, entry.name]) + ':' : undefined
  return {
    name: entry.name, text: entry.text, order: entry.order,
    [added]: { name: entry.name, identity, group, originalText: entry.text, body: fingerprint(entry.text) },
  }
}

const sectionState: SessionStateRegistration<string, Entry[]> = {
  key: 'promptToolSections',
  stateVersion: 3,
  stateSchema: z.array(z.object({ name: z.string(), order: z.number(), body: z.string().optional(), messageId: z.string().optional() })),
  init: () => [],
  apply(state, event) {
    if (event.type !== 'system/message') return state
    const message = event.data.message
    const source = message.source
    if (source.sections === undefined) return state.length === 0 ? state : []
    let next
    for (const section of source.sections) {
      const contributed = section.name.startsWith(prefix)
      if (!contributed && !section.name.startsWith(injectedPrefix)) continue
      next ??= new Map((source.reset ? [] : state).map(entry => [entry.name, entry]))
      if (section.state !== 'active') {
        next.delete(section.name)
        continue
      }
      const text = sectionText(message, section.contentIndex)
      if (text.length === 0) next.delete(section.name)
      else next.set(section.name, { name: section.name, order: section.order,
        ...(contributed ? { body: fingerprint(text), messageId: message.id } : {}) })
    }
    return next === undefined ? source.reset && state.length > 0 ? [] : state : [...next.values()]
  },
}

function nameContributions(list: Section[], previous: Entry[], authored: Authors, hidden: Entry[] | undefined, records: Records, warnOnce: WarnOnce) {
  const assigned = new Map<Section, string>()
  const groups = new Map<string, Section[]>()
  const occupied = new Set(hidden?.map(section => section.name))
  for (const section of list) if (!isAddedSection(section)) occupied.add(section.name)
  for (const section of list) {
    const contribution = section[added]
    if (contribution === undefined) continue
    const key = contribution.identity ?? contribution.group!
    const group = groups.get(key) ?? []
    group.push(section)
    groups.set(key, group)
  }
  const candidates = new Map<string, Entry[]>()
  const collect = (entry: Entry, exclude?: Set<string>) => {
    const explicit = entry.name.startsWith(explicitPrefix)
    const group = explicit ? entry.name.split('~')[0]! : entry.name.slice(0, entry.name.lastIndexOf(':') + 1)
    if (!groups.has(group) || exclude?.has(group) || occupied.has(entry.name)) return
    const suffix = entry.name.slice(group.length)
    if (explicit ? suffix !== '' && !/^~[1-9]\d{0,9}$/.test(suffix) : !/^(?:0|[1-9]\d{0,9})(?:~[1-9]\d*)?$/.test(suffix)) return
    const entries = candidates.get(group) ?? []
    entries.push(entry)
    candidates.set(group, entries)
  }
  for (const entry of previous) collect(entry)
  const committedGroups = new Set(candidates.keys())
  for (const entry of authored.values()) collect(entry, committedGroups)
  const acceptedAuthor = (entry: Entry) => {
    const known = authored.get(entry.name)
    return known !== undefined && (entry === known || known.delivered === entry.body) ? known : undefined
  }
  const originalBody = (entry: Entry) => {
    const known = acceptedAuthor(entry)
    if (known !== undefined) return known.body
    if (entry.messageId === undefined) return entry.body
    if (!records.has(entry.messageId)) records.set(entry.messageId, readSectionRecord(entry.messageId, warnOnce))
    return records.get(entry.messageId)?.get(entry.name) ?? entry.body
  }
  for (const [key, sections] of groups) {
    const explicit = key.startsWith(explicitPrefix)
    const before = (candidates.get(key) ?? []).sort((a, b) =>
      (acceptedAuthor(a)?.order ?? a.order) - (acceptedAuthor(b)?.order ?? b.order) || compareName(a.name, b.name))
    const matches = new Map<string | undefined, Entry[]>()
    let sequence = 0
    for (let index = before.length - 1; index >= 0; index--) {
      const entry = before[index]!
      const ordinal = explicit ? Number(entry.name.slice(key.length + 1)) : Number.parseInt(entry.name.slice(key.length), 10)
      sequence = Math.max(sequence, ordinal + 1)
      const body = explicit && sections.length === 1 && before.length === 1 ? undefined : originalBody(entry)
      const bucket = matches.get(body) ?? []
      bucket.push(entry)
      matches.set(body, bucket)
    }
    const used = new Set<string>()
    for (const section of sections) {
      const entry = matches.get(section[added]!.body)?.pop()
      if (entry === undefined) continue
      used.add(entry.name)
      assigned.set(section, entry.name)
    }
    const unclaimed = before.filter(entry => !used.has(entry.name))
    let next = 0
    for (const section of sections) {
      if (assigned.has(section)) continue
      const available = unclaimed[next++]
      assigned.set(section, available?.name ?? (explicit ? sequence === 0 ? key : key + '~' + sequence : key + sequence))
      if (available === undefined) sequence++
    }
  }
  const next: Authors = new Map()
  const sections = list.map(section => {
    const identity = assigned.get(section)
    if (identity === undefined) return section
    let actual = identity
    const canonical = identity.split('~')[0]!
    for (let suffix = 1; occupied.has(actual); suffix++) actual = canonical + '~' + suffix
    occupied.add(actual)
    const { [added]: contribution, ...rest } = section
    const body = contribution!.body
    next.set(actual, { name: actual, order: next.size, body,
      delivered: section.text === contribution!.originalText ? body : fingerprint(section.text) })
    return { ...rest, name: actual }
  })
  return { sections, authored: next }
}

function comparePlacement(a: Section, b: Section) {
  if (a.order === undefined) return b.order === undefined ? 0 : 1
  if (b.order === undefined) return -1
  return compareSection(a, b)
}

function placeSections(sections: Section[], names: string[]) {
  if (sections.some((section, index) => index > 0 && comparePlacement(sections[index - 1]!, section) > 0)) {
    sections = sections.toSorted(comparePlacement)
  }
  const rank = new Map(names.map((name, index) => [name, index]))
  const movable = sections.filter(section => !section.retire && rank.has(section.name))
    .sort((a, b) => rank.get(a.name)! - rank.get(b.name)!)
  let index = 0
  let previous: Section | undefined
  let overflow = false
  const result = sections.map(slot => {
    const section = !slot.retire && rank.has(slot.name) ? movable[index++]! : slot
    let order = slot.order ?? previous?.order ?? 0
    if (previous !== undefined && (slot.order === undefined || order < previous.order
      || order === previous.order && compareName(previous.name, section.name) >= 0)) {
      order = previous.order + Math.max(Number.MIN_VALUE, Math.abs(previous.order) * Number.EPSILON)
      if (!Number.isFinite(order)) { order = Number.MAX_VALUE; overflow = true }
    }
    return previous = order === section.order ? section : { ...section, order }
  })
  if (overflow) for (let i = result.length - 2; i >= 0; i--) {
    const section = result[i]!, next = result[i + 1]!
    if (compareSection(section, next) >= 0) {
      result[i] = { ...section, order: next.order - Math.max(Number.MIN_VALUE, Math.abs(next.order) * Number.EPSILON) }
    }
  }
  return result
}

function finalizeSections(assembly: Presentation, names: string[], previous: Entry[], authored: Authors = new Map(), withdraw: boolean, records: Records = new Map(), warnOnce: WarnOnce) {
  const list = assembly?.sections
  if (!Array.isArray(list)) return { assembly, authored }
  const hidden = assembly[filteredSections]
  const hasContributions = list.some(isAddedSection)
  const named = hasContributions ? nameContributions(list, previous, authored, hidden, records, warnOnce) : { sections: list, authored }
  let sections = named.sections
  if (sections !== list || names.length > 1) sections = placeSections(sections, names)
  if (withdraw && (hidden?.length || previous.length)) {
    const visible = new Set(sections.map(section => section.name))
    const withdrawals = []
    for (const section of [...(hidden ?? []), ...previous]) {
      if (visible.has(section.name)) continue
      withdrawals.push({ name: section.name, order: section.order, text: '' })
      visible.add(section.name)
    }
    if (withdrawals.length > 0) sections = [...sections, ...withdrawals]
  }
  if (hidden === undefined) return { assembly: sections === list ? assembly : { ...assembly, sections }, authored: named.authored }
  const { [filteredSections]: _hidden, ...rest } = assembly
  return { assembly: { ...rest, sections }, authored: named.authored }
}

function createRootSectionPresentation(ctx: Context) {
  const owners = new Set<Owner>()
  let recent = new WeakMap<Session, ReturnType<typeof sectionSources>>()
  const invalidate = () => { recent = new WeakMap() }
  const warnOnce = createWarnOnce(ctx, 'prompt-tool sections')
  let stateRegistration: SessionStateRegistrationResult<Entry[]> | undefined
  let stateHandlePromise: Promise<SessionStateHandle<Entry[]> | undefined> | undefined
  const authors = new WeakMap<Session, Authors>()
  let authoredWithoutSession: Authors = new Map()
  const coldRecords = new WeakMap<Entry[], Records>()
  let off: (() => void) | undefined
  let offChange: (() => void) | undefined
  const unbind = () => {
    off?.()
    offChange?.()
    off = offChange = undefined
    invalidate()
  }
  let active = true
  let durable = false
  const readCommitted = (session?: Session, handle?: SessionStateHandle<Entry[]>) => {
    if (session === undefined || handle === undefined) return undefined
    const sessionData = getService<Context['sessionData']>(ctx, 'sessionData')
    const view = typeof session.readonlyView === 'function' ? session.readonlyView() : undefined
    const entry = view !== undefined && typeof view.getState === 'function'
      ? view.getState(sectionState.key)
      : view !== undefined && typeof sessionData?.getState === 'function'
        ? sessionData.getState(view, sectionState.key)
        : undefined
    if (entry?.meta?.error === true) {
      warnOnce(`prompt-tool: session "${session.id}" section state failed (seq ${String(entry.meta.seq)}); isolating with empty prefix`, `section-state-error:${session.id}`)
      return []
    }
    try {
      return handle.stateOf(session)
    } catch (error) {
      warnOnce(`prompt-tool: session "${session.id}" section state unavailable (${String(error instanceof Error ? error.message : error)}); isolating with empty prefix`, `section-state-error:${session.id}`)
      return []
    }
  }
  const bind = () => {
    bindAdmissionTracking(ctx)
    off?.()
    offChange ??= ctx.on('system-prompt/change', invalidate)
    off = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const session = context?.session
      const current = recent
      let result: PromptPresentation
      let input: Section[] | undefined
      try {
        result = await next()
        input = beforeEdits.get(context)
      } finally { beforeEdits.delete(context) }
      if (!active) return result
      if (session && !context.signal?.aborted && Array.isArray(assembly?.sections) && Array.isArray(result?.sections)) {
        // 工具步骤限定的段只能在真实装配时取到，此时新增段仍保留作者名。
        current.set(session, sectionSources(assembly.sections, input, result.sections))
      }
      if (session !== undefined && stateHandlePromise === undefined) {
        const sessionData = getService<Context['sessionData']>(ctx, 'sessionData')
        if (sessionData !== undefined && typeof sessionData.register === 'function') {
          try {
            stateRegistration = sessionData.register(sectionState)
            stateHandlePromise = Promise.resolve(stateRegistration).catch(error => {
              warnOnce(`prompt-tool: sessionData section state registration failed (${String(error instanceof Error ? error.message : error)}); isolating with empty prefix`, 'section-state-register-error')
              return undefined
            })
          } catch (error) {
            warnOnce(`prompt-tool: sessionData section state registration failed (${String(error instanceof Error ? error.message : error)}); isolating with empty prefix`, 'section-state-register-error')
            stateHandlePromise = Promise.resolve(undefined)
          }
        }
      }
      const handle = session === undefined ? undefined : await stateHandlePromise
      if (!active) return result
      const committed = readCommitted(session, handle)
      if (committed?.length) durable = true
      const chain = context?.scope === undefined ? [] : scopeChainOf(context.scope)
      const ordered = [...new Set([...owners].filter(owner => owner.scope === undefined || chain.includes(owner.scope))
        .flatMap(owner => owner.names()))]
      if (result?.sections === assembly?.sections && ordered.length < 2 && (committed?.length ?? 0) === 0) return result
      const authored = session === undefined ? authoredWithoutSession : authors.get(session)
      let records
      if (session !== undefined && committed?.length) {
        records = coldRecords.get(committed)
        if (records === undefined) coldRecords.set(committed, records = new Map())
      }
      const final = finalizeSections(result, ordered, committed ?? [], authored, session !== undefined, records, warnOnce)
      if (session !== undefined && final.authored.size) durable = true
      const admissionAuthors = presentationAuthors.getStore()
      if (admissionAuthors !== undefined && final.authored !== authored) {
        for (const [section, author] of final.authored) admissionAuthors.set(section, author)
      }
      if (session === undefined) authoredWithoutSession = final.authored
      else authors.set(session, final.authored)
      return final.assembly
    }, { prepend: true })
  }
  return { owners, bind, recent: (session: Session) => recent.get(session),
    invalidate(session: Session) { recent.delete(session) },
    remove(owner: Owner) {
      durable ||= owner.standalone
      owners.delete(owner)
      if (owners.size === 0 && !durable) unbind()
    },
    dispose() {
      active = false
      unbind()
      if (typeof stateRegistration === 'function') {
        try { void Promise.resolve(stateRegistration()).catch(() => {}) } catch {}
      } else {
        void stateHandlePromise?.then(handle => handle?.dispose?.()).catch(() => {})
      }
    },
  }
}

export function createSectionPresentation(ctx: Context, names: () => string[], standalone = false) {
  const root = (cordisRoot(ctx) ?? ctx) as Context
  let presentation = sectionPresentations.get(root)
  if (presentation === undefined) {
    presentation = createRootSectionPresentation(root)
    const current = presentation
    sectionPresentations.set(root, current)
    root.effect(() => () => { current.dispose(); sectionPresentations.delete(root) }, 'prompt-tool sections')
  }
  const owner = { scope: scopeOf(ctx), names, standalone }
  const release = () => presentation.remove(owner)
  if (!standalone) ctx.effect(() => release, 'prompt-tool section order owner')
  return {
    bind() { presentation.owners.add(owner); presentation.bind() },
    invalidate(session?: Session) { if (session) presentation.invalidate(session) },
    dispose: release,
  }
}

export function bindStandaloneSections(ctx: Context) {
  const listener = createSectionPresentation(ctx, () => [], true)
  listener.bind()
  listener.dispose()
}
