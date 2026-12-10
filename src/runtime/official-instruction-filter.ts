import { instructionBlocks } from '../../engine/instruction-blocks.mjs'

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

interface Change {
  path: string
  action: 'set' | 'replace' | 'remove'
  [key: string]: unknown
}

export function filterOfficialInstructionMessages(
  messages: unknown[],
  isDisabled: (path: string, source: Record<string, unknown>) => boolean,
): { messages: unknown[]; diagnostics: string[] } {
  const diagnostics: string[] = []
  let changed = false
  const filtered = messages.flatMap((message) => {
    if (!isRecord(message) || !isRecord(message.source) || message.source.kind !== 'agent-instructions') return [message]
    const source = message.source
    if (!Array.isArray(source.changes)) return [message]
    const changes = source.changes as unknown[]
    const disabled = new Set(changes.flatMap(change =>
      isRecord(change) && typeof change.path === 'string' && isDisabled(change.path, source) ? [change.path] : []))
    if (disabled.size === 0) return [message]
    const keepOriginal = () => {
      diagnostics.push(`无法可靠分段官方指令消息 ${String(message.id ?? '')}，已原样放行`)
      return [message]
    }
    if (!changes.every(change => isRecord(change) && typeof change.path === 'string'
      && ['set', 'replace', 'remove'].includes(change.action)) || !Array.isArray(message.content)) return keepOriginal()
    const entries = changes as Change[]
    if (source.baseline === true && entries.some(entry => entry.action === 'remove')) return keepOriginal()
    const counts = new Map<string, number>()
    const keyOf = (path: string, action: string) => `${action}\0${path}`
    for (const entry of entries) {
      const key = keyOf(entry.path, entry.action)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const paths = new Set(entries.map(entry => entry.path))
    const observed = new Map<string, number>()
    const content: unknown[] = []
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return keepOriginal()
      const text = block.text as string
      const close = text.lastIndexOf('\n</system-reminder>')
      if (!text.startsWith('<system-reminder>\n') || close < 0
        || text.slice(close) !== '\n</system-reminder>'
        || text.indexOf('</system-reminder>') !== close + 1) return keepOriginal()
      const headings = instructionBlocks(text).filter(segment => paths.has(segment.path))
      for (const segment of headings) {
        const key = keyOf(segment.path, segment.action)
        const count = (observed.get(key) ?? 0) + 1
        if (count > (counts.get(key) ?? 0)) return keepOriginal()
        observed.set(key, count)
      }
      if (!headings.some(segment => disabled.has(segment.path))) {
        content.push(block)
        continue
      }
      const kept: string[] = []
      for (const [index, segment] of headings.entries()) {
        const next = headings[index + 1]?.index
        if (next !== undefined && text.slice(next - 2, next) !== '\n\n') return keepOriginal()
        if (!disabled.has(segment.path)) kept.push(text.slice(segment.index, next === undefined ? close : next - 2))
      }
      if (kept.length > 0) {
        const body = text.slice(0, headings[0]!.index) + kept.join('\n\n')
        content.push({ ...block, text: body + text.slice(close) })
      }
    }
    for (const [key, count] of counts) {
      if (observed.get(key) !== count) return keepOriginal()
    }
    const remaining = entries.filter(entry => !disabled.has(entry.path))
    changed = true
    if (remaining.length === 0) return []
    return [{ ...message, content, source: { ...source, changes: remaining } }]
  })
  return { messages: changed ? filtered : messages, diagnostics }
}

export function adaptOfficialInstructionIntros(
  messages: unknown[],
  introOf: (source: Record<string, unknown>) => string | undefined,
  diagnostics: string[] = [],
): unknown[] {
  let changed = false
  const result = messages.map(message => {
    if (!isRecord(message) || !isRecord(message.source) || message.source.kind !== 'agent-instructions') return message
    const intro = introOf(message.source)
    if (intro === undefined) return message
    const validation = filterOfficialInstructionMessages([message], () => true)
    const changes: unknown[] = Array.isArray(message.source.changes) ? message.source.changes : []
    const paths = new Set(changes.flatMap(change => isRecord(change) && typeof change.path === 'string' ? [change.path] : []))
    const prefix = '<system-reminder>\n'
    const parsed = (Array.isArray(message.content) ? message.content : []).map(block => {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return undefined
      const headings = instructionBlocks(block.text)
      const first = headings[0]
      if (first === undefined || headings.some(heading => !paths.has(heading.path))
        || block.text.indexOf('<system-reminder>', prefix.length) >= 0) return undefined
      const introEnd = block.text.slice(0, first.index).indexOf('\n\n', prefix.length)
      return introEnd < 0 ? undefined : { block, introEnd }
    })
    if (validation.diagnostics.length > 0 || paths.size === 0 || parsed.length === 0 || parsed.some(block => block === undefined)) {
      diagnostics.push(`官方指令消息 ${String(message.id ?? '')} 包装或分段不明确，导语保持原样`)
      return message
    }
    let messageChanged = false
    const content = parsed.map(item => {
      const { block, introEnd } = item!
      const next = `${prefix}${intro.trim()}\n\n${block.text.slice(introEnd + 2)}`
      if (next === block.text) return block
      changed = true
      messageChanged = true
      return { ...block, text: next }
    })
    return messageChanged ? { ...message, content } : message
  })
  return changed ? result : messages
}
