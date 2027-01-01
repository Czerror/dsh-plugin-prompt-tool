import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { conversationText, historyEvents, messageProjector, viewRestricted } from '../internal/history-view.ts'
import { isConversationMessage } from './condition-facts.ts'
import { machinePaths } from './machine-paths.ts'
import { currentWorkingDirectory } from './working-directory.ts'
import { createHash } from 'node:crypto'

function lastMessageOf(session: unknown, role: 'user' | 'assistant') {
  const events = historyEvents(session)
  const nodes = viewRestricted(session, events) ? session.surface.nodes : undefined
  const derive = messageProjector(session)
  const type = `${role}/message`
  for (let index = (nodes ?? events).length - 1; index >= 0; index--) {
    const event = events[nodes?.[index] ?? index]
    if (event?.type !== type) continue
    const message = derive ? derive(event) : event.data?.message ?? event.data
    if (!isConversationMessage(message, role)) continue
    const text = conversationText(message?.content).trim()
    if (text.length > 0) return text
  }
  return ''
}

function pickRandom(arg: string | undefined, seed?: string) {
  const input = String(arg ?? '')
  const items = input.includes('::') ? input.split('::')
    : input.split(/(?<!\\),/).map(item => item.trim().replaceAll('\\,', ','))
  if (items.length === 0) return ''
  const random = seed === undefined ? Math.random() : createHash('sha256').update(seed).digest().readUInt32BE() / 2 ** 32
  return items[Math.floor(random * items.length)]!
}

function rollDice(arg: string | undefined) {
  const raw = String(arg ?? '').replace(/\s+/g, '').toLowerCase()
  const text = /^\d+$/.test(raw) ? `1d${raw}` : raw
  const match = text.match(/^(\d*)d(\d+)([+-]\d+)?$/)
  if (match === null) return ''
  const count = match[1] === '' ? 1 : Number.parseInt(match[1]!, 10)
  const sides = Number.parseInt(match[2]!, 10)
  const modifier = match[3] === undefined ? 0 : Number.parseInt(match[3], 10)
  if (!Number.isSafeInteger(count) || count <= 0 || count > 100 || !Number.isSafeInteger(sides) || sides <= 0 || !Number.isSafeInteger(modifier) || !Number.isSafeInteger(count * sides + Math.abs(modifier))) return ''
  let sum = 0
  for (let index = 0; index < count; index++) sum += 1 + Math.floor(Math.random() * sides)
  return String(sum + modifier)
}

function chancePercent(arg: string | undefined) {
  const value = Number(String(arg ?? '').replace('%', '').trim())
  if (!Number.isFinite(value)) return ''
  return Math.random() * 100 < value ? 'true' : 'false'
}

function formatTime(now: Date) {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

function formatDate(now: Date) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const DYNAMIC_MACROS: Record<string, (arg?: string, session?: unknown) => string> = {
  lastusermessage: (_arg, session) => lastMessageOf(session, 'user'),
  lastcharmessage: (_arg, session) => lastMessageOf(session, 'assistant'),
  charifnotgroup: () => '',
  random: (arg) => pickRandom(arg),
  pick: (arg) => pickRandom(arg),
  roll: (arg) => rollDice(arg),
  chance: (arg) => chancePercent(arg),
  time: () => formatTime(new Date()),
  date: () => formatDate(new Date()),
  weekday: () => '星期' + '日一二三四五六'[new Date().getDay()],
  isotime: () => new Date().toISOString().slice(11, 19),
  isodate: () => new Date().toISOString().slice(0, 10),
  newline: () => '\n',
  pipe: () => '|',
}

const builtinNames = new Set(Object.keys(machinePaths()))

export function isReservedInterpolationName(key: unknown) {
  const name = String(key ?? '')
  return builtinNames.has(name) || Object.hasOwn(DYNAMIC_MACROS, name.toLowerCase())
}

export function isModuleVariableName(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key === key.trim() && Buffer.byteLength(key) <= 256
    && !['__proto__', 'constructor', 'prototype'].includes(key) && !isReservedInterpolationName(key)
}

interface InterpolationOptions {
  ctx?: Context
  keep?: ReadonlySet<string>
  sourceId?: string
  literalKeys?: ReadonlySet<string>
}

export function interpolateVariables(text: string, variables: Readonly<Record<string, unknown>>, session?: Agent['session'], { ctx, keep, sourceId = '', literalKeys }: InterpolationOptions = {}): string {
  let builtins: Record<string, string> | undefined
  const active = new Set<string>()
  let pickCount = 0
  let remainingChars = 1024 * 1024
  let remainingExpansions = 4096
  function render(input: string, depth = 0): string {
    return normalizeMacroSyntax(input).replace(REFERENCE_RE, (whole: string, key: string, arg?: string) => {
      if (arg === undefined && keep?.has(key)) return `{{${key}}}`
      if (active.has(key)) return whole
      let value
      if (Object.hasOwn(variables, key)) value = String(variables[key] ?? '')
      else if (key.toLowerCase() === 'pick') value = pickRandom(arg, JSON.stringify([session?.id ?? '', sourceId, pickCount++]))
      else if (Object.hasOwn(DYNAMIC_MACROS, key.toLowerCase())) value = DYNAMIC_MACROS[key.toLowerCase()]!(arg, session)
      else if (builtinNames.has(key)) {
        builtins ??= machinePaths(currentWorkingDirectory(ctx, session))
        value = builtins[key]!
      } else return whole
      const growth = Math.max(0, value.length - whole.length)
      const nested = value.includes('{{') && !(Object.hasOwn(variables, key) && literalKeys?.has(key))
      if (growth > remainingChars || (nested && (depth >= 32 || remainingExpansions <= 0))) return whole
      remainingChars -= growth
      if (!nested) return value
      remainingExpansions--
      active.add(key)
      try {
        return render(value, depth + 1)
      } finally {
        active.delete(key)
      }
    })
  }
  return render(text)
}

export function interpolateStatic(text: string, variables: Readonly<Record<string, unknown>>, cwd: string | undefined, sourceId: string) {
  return interpolateVariables(text, { ...machinePaths(cwd), ...variables }, undefined, { sourceId })
}

export const RUNTIME_FACTS = new Set([
  'lastusermessage',
  'lastcharmessage',
  'charifnotgroup',
  'time',
  'date',
  'weekday',
  'isotime',
  'isodate',
])

export function runtimeFactValue(name: string, session?: unknown) {
  const key = String(name ?? '').toLowerCase()
  if (!RUNTIME_FACTS.has(key)) return undefined
  return DYNAMIC_MACROS[key]!(undefined, session)
}

const REFERENCE_RE = /\{\{\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*(?:::([^{}]*?))?\}\}/g

const MACRO_ALIASES = 'roll|random|pick|chance'
const MACRO_SPACE_RE = new RegExp(`\\{\\{\\s*(${MACRO_ALIASES})\\s+([^{}]*?)\\s*\\}\\}`, 'gi')
const MACRO_SINGLE_COLON_RE = new RegExp(`\\{\\{\\s*(${MACRO_ALIASES})\\s*:(?!:)\\s*([^{}]*?)\\s*\\}\\}`, 'gi')

export function normalizeMacroSyntax(text: string) {
  return text
    .replace(MACRO_SPACE_RE, (_whole, macro, arg) => `{{${String(macro).toLowerCase()}::${arg}}}`)
    .replace(MACRO_SINGLE_COLON_RE, (_whole, macro, arg) => `{{${String(macro).toLowerCase()}::${arg}}}`)
}

export function stripDeclaredRefs(text: string, keys: ReadonlySet<string>) {
  return typeof text === 'string'
    ? text.replace(REFERENCE_RE, (whole, key) => keys.has(key) ? '' : whole)
    : text
}

export function stripUnresolvedRefs(text: string, keep?: ReadonlySet<string>) {
  const stripped = []
  let out = ''
  let index = 0
  while (index < text.length) {
    const open = text.indexOf('{{', index)
    if (open < 0) {
      out += text.slice(index)
      break
    }
    out += text.slice(index, open)
    const rest = text.slice(open)
    const group = /^\{\{([^{}]*)\}\}/.exec(rest)
    if (group !== null) {
      if (/^[a-z][a-z0-9_]*$/.test(group[1]!) && keep?.has(group[1]!)) {
        out += group[0]
        index = open + group[0].length
        continue
      }
      stripped.push(group[0])
      index = open + group[0].length
      continue
    }
    if (rest.indexOf('}}', 2) >= 0) {
      stripped.push(rest.slice(0, 2))
      index = open + 2
      continue
    }
    out += '{{'
    index = open + 2
  }
  return { text: out, stripped }
}
