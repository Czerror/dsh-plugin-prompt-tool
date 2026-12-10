import { currentEvents } from './history.mjs'
import { machinePaths } from './machine-paths.mjs'
import { createHash } from 'node:crypto'

function lastMessageOf(session, type) {
  const events = currentEvents(session)
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type !== type) continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content
      .map((block) => (block !== null && typeof block === 'object' && typeof block.text === 'string') ? block.text : '')
      .join('')
      .trim()
    if (text.length > 0) return text
  }
  return ''
}

function pickRandom(arg, seed) {
  const input = String(arg ?? '')
  const items = input.includes('::') ? input.split('::')
    : input.split(/(?<!\\),/).map(item => item.trim().replaceAll('\\,', ','))
  if (items.length === 0) return ''
  const random = seed === undefined ? Math.random() : createHash('sha256').update(seed).digest().readUInt32BE() / 2 ** 32
  return items[Math.floor(random * items.length)]
}

function rollDice(arg) {
  const raw = String(arg ?? '').replace(/\s+/g, '').toLowerCase()
  const text = /^\d+$/.test(raw) ? `1d${raw}` : raw
  const match = text.match(/^(\d*)d(\d+)([+-]\d+)?$/)
  if (match === null) return ''
  const count = match[1] === '' ? 1 : Number.parseInt(match[1], 10)
  const sides = Number.parseInt(match[2], 10)
  const modifier = match[3] === undefined ? 0 : Number.parseInt(match[3], 10)
  if (!Number.isSafeInteger(count) || count <= 0 || count > 100 || !Number.isSafeInteger(sides) || sides <= 0 || !Number.isSafeInteger(modifier) || !Number.isSafeInteger(count * sides + Math.abs(modifier))) return ''
  let sum = 0
  for (let index = 0; index < count; index++) sum += 1 + Math.floor(Math.random() * sides)
  return String(sum + modifier)
}

function chancePercent(arg) {
  const value = Number(String(arg ?? '').replace('%', '').trim())
  if (!Number.isFinite(value)) return ''
  return Math.random() * 100 < value ? 'true' : 'false'
}

function formatTime(now) {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

function formatDate(now) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const DYNAMIC_MACROS = {
  lastusermessage: (_arg, session) => lastMessageOf(session, 'user/message'),
  lastcharmessage: (_arg, session) => lastMessageOf(session, 'assistant/message'),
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

function builtinVariables(session) {
  return machinePaths(session)
}

let builtinNames
function builtinNameSet() {
  return (builtinNames ??= new Set(Object.keys(builtinVariables())))
}

export function isReservedInterpolationName(key) {
  const name = String(key ?? '')
  return builtinNameSet().has(name) || Object.hasOwn(DYNAMIC_MACROS, name.toLowerCase())
}

export function interpolateVariables(text, variables, session, keep, sourceId = '', literalKeys) {
  const builtins = builtinVariables(session)
  const active = new Set()
  let pickCount = 0
  let remainingChars = 1024 * 1024
  let remainingExpansions = 4096
  function render(input, depth = 0) {
    return normalizeMacroSyntax(input).replace(REFERENCE_RE, (whole, key, arg) => {
      if (arg === undefined && keep?.has(key)) return `{{${key}}}`
      if (active.has(key)) return whole
      let value
      if (Object.hasOwn(variables, key)) value = String(variables[key] ?? '')
      else if (key.toLowerCase() === 'pick') value = pickRandom(arg, JSON.stringify([session?.id ?? '', sourceId, pickCount++]))
      else if (Object.hasOwn(DYNAMIC_MACROS, key.toLowerCase())) value = DYNAMIC_MACROS[key.toLowerCase()](arg, session)
      else if (Object.hasOwn(builtins, key)) value = builtins[key]
      else return whole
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

export function interpolateStatic(text, variables, keep, sourceId) {
  return interpolateVariables(text, variables, undefined, keep, sourceId)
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

export function runtimeFactValue(name, session) {
  const key = String(name ?? '').toLowerCase()
  if (!RUNTIME_FACTS.has(key)) return undefined
  return DYNAMIC_MACROS[key](undefined, session)
}

const REFERENCE_RE = /\{\{\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*(?:::([^{}]*?))?\}\}/g

const MACRO_ALIASES = 'roll|random|pick|chance'
const MACRO_SPACE_RE = new RegExp(`\\{\\{\\s*(${MACRO_ALIASES})\\s+([^{}]*?)\\s*\\}\\}`, 'gi')
const MACRO_SINGLE_COLON_RE = new RegExp(`\\{\\{\\s*(${MACRO_ALIASES})\\s*:(?!:)\\s*([^{}]*?)\\s*\\}\\}`, 'gi')

export function normalizeMacroSyntax(text) {
  return text
    .replace(MACRO_SPACE_RE, (_whole, macro, arg) => `{{${String(macro).toLowerCase()}::${arg}}}`)
    .replace(MACRO_SINGLE_COLON_RE, (_whole, macro, arg) => `{{${String(macro).toLowerCase()}::${arg}}}`)
}

export function stripDeclaredRefs(text, keys) {
  return typeof text === 'string'
    ? text.replace(REFERENCE_RE, (whole, key) => keys.has(key) ? '' : whole)
    : text
}

export function stripUnresolvedRefs(text, keep) {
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
      if (/^[a-z][a-z0-9_]*$/.test(group[1]) && keep?.has(group[1])) {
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
