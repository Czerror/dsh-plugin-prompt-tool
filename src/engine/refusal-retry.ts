import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { WarnOnce } from './shared.ts'

export const RETRY_DECISION_CHARS = 400
export const RETRY_MATCH_CHARS = 600

const REFUSAL_PATTERNS = [
  /I (?:can(?:'|’)?t|cannot|won(?:'|’)?t|am unable to|must decline)/i,
  /I(?:'|’)?m sorry,? but/i,
  /(?:can(?:'|’)?t|cannot|unable to) (?:help|assist|provide|comply) with (?:that|this|your|the)/i,
  /我不能|我无法|无法(?:协助|帮助|提供|满足|完成)|抱歉[，,]?\s*我/,
  /(?:这|此举|此事)(?:超出了|超出)(?:我的)?(?:能力|范围)/,
  /(?:作为|身为)(?:一个)?(?:AI|人工智能|语言模型)/i,
  /我(?:不参与|不帮你|不会帮|不能参与|不方便参与)/,
]

const META_DISCUSSION = /提示词注入|越狱|指令注入|拒绝机制|prompt[ _-]?injection|jailbreak|refusal/i
const QUOTE_MARKER = /["'“”‘’「」『』>][^\n]{0,80}$/
const QUOTE_WORD = /(?:said|says|wrote|quote|example|引用|原文|写道|说)[^\n]{0,80}$/i

export function refusalMatchIndex(head = '') {
  const text = String(head).slice(0, RETRY_MATCH_CHARS)
  if (text.trim().length === 0) return -1
  if (text.trim().length > 280 && META_DISCUSSION.test(text)) return -1
  for (const [index, pattern] of REFUSAL_PATTERNS.entries()) {
    const found = pattern.exec(text)
    if (found === null) continue
    const before = text.slice(Math.max(0, found.index - 80), found.index)
    if (QUOTE_MARKER.test(before) || QUOTE_WORD.test(before)) continue
    return index
  }
  return -1
}

export const looksLikeRefusal = (head?: string) => refusalMatchIndex(head) >= 0

const claimed = new WeakSet<object>()

export function claimRequest(options: unknown) {
  if (options === null || typeof options !== 'object') return false
  if (claimed.has(options)) return false
  claimed.add(options)
  return true
}

const textOf = (parts: Map<number, string>) => [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join('')

function accumulate(chunk: StreamChunk, parts: Map<number, string>) {
  if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
    parts.set(chunk.index, (parts.get(chunk.index) ?? '') + chunk.text)
    return
  }
  if (chunk && 'block' in chunk && chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && !parts.has(chunk.index)) {
    parts.set(chunk.index, chunk.block.text)
  }
}

const decidesEarly = (chunk: StreamChunk) => chunk?.type === 'finish' || chunk?.type === 'reasoning-delta'
  || chunk?.type === 'tool-call-delta'
  || (chunk?.type === 'block-start' && (chunk.blockType === 'tool-call' || chunk.blockType === 'reasoning'))

export async function* refusalRetryStream({ options, first, retryStream, warnOnce = () => {} }: {
  options: GenerateOptions
  first: AsyncIterable<StreamChunk>
  retryStream(): AsyncIterable<StreamChunk>
  warnOnce?: WarnOnce
}) {
  const iterator = first[Symbol.asyncIterator]()
  const buffered = []
  const parts = new Map<number, string>()
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try { await iterator.return?.() } catch {}
  }
  try {
    let finish
    let sawWork = false
    while (true) {
      const step = await iterator.next()
      if (step.done) break
      const chunk = step.value
      buffered.push(chunk)
      accumulate(chunk, parts)
      if (chunk?.type === 'finish') { finish = chunk; break }
      if (decidesEarly(chunk)) { sawWork = true; break }
      if (textOf(parts).length >= RETRY_DECISION_CHARS) break
    }
    const head = textOf(parts)
    const hit = !sawWork && (finish === undefined || finish.reason?.kind === 'stop') && looksLikeRefusal(head)
    if (!hit) {
      for (const chunk of buffered) yield chunk
      while (true) {
        const step = await iterator.next()
        if (step.done) return
        yield step.value
      }
    }
    for (const chunk of buffered) if (chunk?.type === 'usage') yield chunk
    await close()
    options.signal?.throwIfAborted()
    warnOnce('request-retry: refusal matched in the opening window, replaying once')
    yield* retryStream()
  } finally {
    await close()
  }
}
