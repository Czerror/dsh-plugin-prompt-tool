import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Buffer } from 'node:buffer'
import { interpolateVariables, isReservedInterpolationName, normalizeMacroSyntax } from './interpolate.ts'

export interface TemplateSnapshot {
  module?: Readonly<Record<string, string>>
  moduleRefs?: ReadonlyMap<string, unknown>
  global?: Readonly<Record<string, string>>
  sessionVariables?: Readonly<Record<string, string>>
  runtime?: Readonly<Record<string, string | undefined>>
  readRuntime?: (key: string) => string | undefined
  ctx?: Context
  session?: Agent['session']
  sourceId?: string
  readOnly?: boolean
  samples?: Map<string, string>
}
export interface TemplateResult {
  text: string
  reads: Array<'global' | 'module' | 'session'>
  changes?: { scope: 'global' | 'module' | 'session'; values: Record<string, string> }
}
type VariableDomain = TemplateResult['reads'][number]
type Expand = (value: string) => string
interface LocatedValue { domain: VariableDomain; value: string }

const MAX_BYTES = 1024 * 1024
const MAX_DEPTH = 32
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function byteLength(text: string) {
  const size = Buffer.byteLength(text, 'utf8')
  if (size > MAX_BYTES) throw new RangeError('Template text exceeds 1 MiB')
  return size
}

function macroEnd(text: string, start: number, depth = 0) {
  const frames = [{ braces: 0, brackets: 0, quote: false, escape: false }]
  if (depth >= MAX_DEPTH) throw new RangeError('Template depth exceeds 32')
  for (let index = start + 2; index < text.length; index++) {
    const frame = frames.at(-1)!, char = text[index]
    if (frame.escape) { frame.escape = false; continue }
    if (frame.quote && char === '\\') { frame.escape = true; continue }
    if (char === '"' && (frame.quote || frame.braces > 0 || frame.brackets > 0)) { frame.quote = !frame.quote; continue }
    if (text.startsWith('{{', index)) {
      if (depth + frames.length >= MAX_DEPTH) throw new RangeError('Template depth exceeds 32')
      frames.push({ braces: 0, brackets: 0, quote: false, escape: false }); index++; continue
    }
    if (frame.quote) continue
    if (char === '{') frame.braces++
    else if (char === '}' && frame.braces > 0) frame.braces--
    else if (text.startsWith('}}', index)) {
      frames.pop()
      if (!frames.length) return index + 2
      index++
    } else if (char === '[') frame.brackets++
    else if (char === ']') frame.brackets = Math.max(0, frame.brackets - 1)
  }
  return -1
}

function isLiteralFragment(text: string) {
  const match = /^\{\{\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\}?$/.exec(text.trimEnd())
  if (!match) return false
  const key = match[1]!
  return !FORBIDDEN_KEYS.has(key) && !isReservedInterpolationName(key)
    && !/^(?:(?:session|module|global|runtime)(?:\.|$)|(?:set|add|get|inc|dec)(?:global)?var$|char$|charifnotgroup$|user$|trim$|ERA$)/i.test(key)
}

export function transformTemplate(text: string, macro: (body: string, expand: Expand, occurrence: number) => string) {
  let work = 0, occurrence = 0
  function walk(source: string, depth = 0): string {
    work += byteLength(source)
    if (work > MAX_BYTES * MAX_DEPTH) throw new RangeError('Template expansion work limit exceeded')
    const chunks: string[] = []
    let size = 0, cursor = 0
    const append = (value: string) => {
      size += byteLength(value)
      if (size > MAX_BYTES) throw new RangeError('Template output exceeds 1 MiB')
      chunks.push(value)
    }
    while (cursor < source.length) {
      const start = source.indexOf('{{', cursor)
      if (start < 0) { append(source.slice(cursor)); break }
      append(source.slice(cursor, start))
      const end = macroEnd(source, start, depth)
      if (end < 0) {
        const rest = source.slice(start)
        if (depth === 0 && isLiteralFragment(rest)) { append(rest); break }
        throw new TypeError('Unclosed template expression')
      }
      append(macro(source.slice(start + 2, end - 2), value => walk(value, depth + 1), occurrence++))
      cursor = end
    }
    return chunks.join('')
  }
  return walk(text)
}

export function splitTemplateArgument(text: string): [string, string | undefined] {
  for (let index = 0; index < text.length; index++) {
    if (text.startsWith('{{', index)) {
      const end = macroEnd(text, index)
      if (end < 0) throw new TypeError('Unclosed template expression')
      index = end - 1
    } else if (text.startsWith('::', index)) return [text.slice(0, index), text.slice(index + 2)]
  }
  return [text, undefined]
}

function addValue(value: string, increment: string) {
  const current = value || '0'
  let parsed
  try { parsed = JSON.parse(current) } catch {}
  if (Array.isArray(parsed)) { parsed.push(increment); return JSON.stringify(parsed) }
  if (Number.isNaN(Number(increment)) || Number.isNaN(Number(current))) return (value || '') + increment
  const result = Number(current) + Number(increment)
  if (!Number.isFinite(result)) throw new RangeError('Template variable number is not finite')
  return String(result)
}

export function evaluateTemplate(text: string, { module = {}, moduleRefs, global = {}, sessionVariables, runtime, readRuntime = key => runtime?.[key], ctx, session, sourceId = '', readOnly = false, samples = new Map<string, string>() }: TemplateSnapshot = {}): TemplateResult {
  const tables = { module: { ...module }, global: { ...global }, session: { ...sessionVariables } }
  const reads = new Set<VariableDomain>(), resolving = new Set<string>(), values: Record<string, string> = {}
  let scope: VariableDomain | undefined, pick = 0
  const keyOf = (key: string) => {
    if (!key || FORBIDDEN_KEYS.has(key) || isReservedInterpolationName(key)) throw new TypeError(`Template variable key blocked: ${key}`)
    return key
  }
  const raw = (domain: VariableDomain, key: string, local = false): LocatedValue | undefined => {
    if (domain === 'session' && sessionVariables === undefined) throw new TypeError('Session variables unavailable')
    reads.add(domain)
    if (Object.hasOwn(tables[domain], key)) return { domain, value: tables[domain][key]! }
    if (domain === 'session' && !local) return raw('module', key)
    if (domain === 'module' && !moduleRefs?.has(key)) {
      reads.add('global')
      if (Object.hasOwn(tables.global, key)) return { domain: 'global', value: tables.global[key]! }
    }
    return undefined
  }
  const read = (found: LocatedValue | undefined, key: string, expand: Expand) => {
    if (!found) return ''
    if (found.domain === 'session') return String(found.value)
    const id = `${found.domain}:${key}`
    if (resolving.has(id)) throw new RangeError(`Template variable cycle: ${id}`)
    resolving.add(id)
    try { return expand(String(found.value)) } finally { resolving.delete(id) }
  }
  const write = (domain: VariableDomain, key: string, value: string) => {
    if (readOnly) throw new TypeError('Read-only template cannot write variables')
    if (scope !== undefined && scope !== domain) throw new TypeError('One template may write only one variable scope')
    byteLength(value)
    scope = domain
    tables[domain][key] = value
    values[key] = value
  }
  const output = transformTemplate(text, (body, expand, occurrence) => {
    const [name, args] = splitTemplateArgument(body)
    const operation = /^(session\.local|session|module|global|runtime)\.(set|get|add|inc|dec)$/.exec(name.trim())
    if (operation) {
      if (args === undefined) throw new TypeError(`Missing arguments for ${name}`)
      const [rawKey, rawValue] = splitTemplateArgument(args)
      const key = keyOf(expand(rawKey).trim()), local = operation[1] === 'session.local', action = operation[2]
      const domain = local ? 'session' : operation[1] as VariableDomain | 'runtime'
      if (domain === 'runtime') {
        if (action !== 'get' || rawValue !== undefined) throw new TypeError('Runtime facts are read-only and cannot use a fallback')
        const value = readRuntime(key)
        if (typeof value !== 'string') throw Object.assign(new TypeError(`Runtime fact unavailable: ${key}`), { code: 'template-fact-unavailable' })
        return value
      }
      if (domain === 'session' && sessionVariables === undefined) throw new TypeError('Session variables unavailable')
      if (readOnly && (action !== 'get' || rawValue !== undefined)) throw new TypeError('Read-only template cannot write variables')
      if (action === 'get') {
        const found = raw(domain, key, local)
        if (found) return read(found, key, expand)
        const fallback = rawValue === undefined ? '' : expand(rawValue)
        if (fallback !== '') write(domain, key, fallback)
        return fallback
      }
      if ((action === 'set' || action === 'add') && rawValue !== undefined) {
        const value = expand(rawValue)
        write(domain, key, action === 'set' ? value : addValue(read(raw(domain, key, local), key, expand), value))
        return ''
      }
      if ((action === 'inc' || action === 'dec') && rawValue === undefined) {
        const value = addValue(read(raw(domain, key, local), key, expand), action === 'inc' ? '1' : '-1')
        write(domain, key, value)
        return value
      }
      throw new TypeError(`Invalid arguments for ${name}`)
    }
    if (/^(session|runtime)\./.test(name.trim())) throw new TypeError(`Unknown template operation: ${name}`)
    if (/^(set|add|get|inc|dec)(global)?var$/i.test(name.trim())) throw new TypeError('ST variable operations are retired; reimport or explicitly convert to module/global operations')
    const whole = normalizeMacroSyntax(`{{${expand(body)}}}`)
    const [key] = splitTemplateArgument(whole.slice(2, -2))
    if (FORBIDDEN_KEYS.has(key)) throw new TypeError(`Template variable key blocked: ${key}`)
    if (args === undefined && !isReservedInterpolationName(key)) {
      const found = raw(sessionVariables === undefined ? 'module' : 'session', key)
      if (found) return read(found, key, expand)
    }
    if (whole.slice(2, -2).includes('{{')) return whole
    const identity = key.toLowerCase() === 'pick' ? `pick:${pick++}` : String(occurrence)
    const sample = `${identity}:${whole}`
    if (!samples.has(sample)) samples.set(sample, interpolateVariables(whole, {}, session, { ctx, sourceId: `${sourceId}:${identity}` }))
    return samples.get(sample)!
  })
  return { text: output, reads: [...reads], ...(scope === undefined ? {} : { changes: { scope, values } }) }
}
