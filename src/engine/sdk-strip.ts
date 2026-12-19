import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'

export const SDK_SECTION_NAME = 'tools:sdk'

const TS_MAPS = ['interface ToolArgsMap {', 'interface ToolOutputMap {'] as const
const TS_MEMBER_KEY = /^ {2}(?:"((?:[^"\\]|\\.)*)"|([A-Za-z_$][A-Za-z0-9_$]*)): (?=[^\s;])/
const TS_DOC = /^ {2,}\/\*\* .* \*\/$/
const TS_EXAMPLE = / When no separate `bash` [^\n]+\n\n`run_code\(\{ code: "inspect\(await tools\.bash\(\{ [^{}\n]+ \}\)\)", description: "[^"\n]+" \}\)`/
const TS_TEMPLATES = new Set([renderToolsSdk([]), renderToolsSdk([], 'script')])
const PY_PROTOCOL_HEADER = 'class Tools(Protocol):'
const PY_FOOTER = 'tools: Tools'
const PY_MEMBER_DEF = /^ {4}async def ([^ (]+)\(self, args: /
const PY_MEMBER_SUBSCRIPT = /^ {4}# tools\[("(?:[^"\\]|\\.)*")\]\(args: /
const PY_CLASS_HEADER = /^class ([A-Za-z_][A-Za-z0-9_]*)\(([A-Za-z_][A-Za-z0-9_]*)\):$/
const PY_PINNED_CLASSES = new Set(['ToolCallError'])

type Span = { start: number; end: number }
type Lines = readonly string[]

function nameSetOf(names: unknown): ReadonlySet<string> {
  if (names instanceof Set) return names
  if (Array.isArray(names)) return new Set(names.filter((item) => typeof item === 'string' && item.length > 0))
  return new Set()
}

function braceDepth(line: string, depth: number) {
  let quote = ''
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== '') {
      if (char === '\\') index += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'" || char === '`') quote = char
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth < 0) return -1
    } else if (char === ';' && depth === 0 && index !== line.length - 1) return -1
  }
  return quote === '' ? depth : -1
}

function decodeQuotedKey(body: string) {
  try {
    const decoded: unknown = JSON.parse(`"${body}"`)
    return typeof decoded === 'string' ? decoded : undefined
  } catch {
    return undefined
  }
}

function findBraceBlock(lines: Lines, header: string) {
  const start = lines.indexOf(header)
  if (start < 0) return undefined
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index] === '}') return { start, end: index }
  }
  return undefined
}

function parseTsMembers(lines: Lines, block: Span) {
  const members = []
  let index = block.start + 1
  while (index < block.end) {
    const docStart = TS_DOC.test(lines[index]!) ? index : -1
    const keyLine = docStart >= 0 ? index + 1 : index
    if (keyLine >= block.end) return undefined
    const match = TS_MEMBER_KEY.exec(lines[keyLine]!)
    if (match === null) return undefined
    const key = match[1] !== undefined ? decodeQuotedKey(match[1]) : match[2]
    if (typeof key !== 'string' || key.length === 0) return undefined
    let end = -1
    let depth = 0
    for (let cursor = keyLine; cursor < block.end; cursor += 1) {
      const line = lines[cursor]!
      if (cursor !== keyLine) {
        if (!line.startsWith('    ') && !line.startsWith('  }')) return undefined
        if (TS_DOC.test(line)) continue
      }
      depth = braceDepth(line, depth)
      if (depth < 0) return undefined
      if (depth === 0) {
        if (!line.endsWith(';')) return undefined
        end = cursor
        break
      }
    }
    if (end < 0) return undefined
    members.push({ start: docStart >= 0 ? docStart : keyLine, end, key })
    index = end + 1
  }
  return members
}

function tsMaps(args: string[], outputs: string[], eol: string) {
  return [args, outputs].map((members, index) => members.length
    ? [TS_MAPS[index], ...members, '}'].join(eol)
    : TS_MAPS[index] + '}').join(eol + eol)
}

export function partitionSdkDeclarations(text: string, names: ReadonlySet<string>) {
  if (!names.size || !text.includes('```ts')) return undefined
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const extensions = new Map<string, string>()
  const base = projectTypeScript(text.split(eol), names, eol, extensions)
  return base !== undefined && extensions.size ? { base, extensions } : undefined
}

function projectTypeScript(lines: Lines, names: ReadonlySet<string>, eol: string, extensions?: Map<string, string>) {
  const args = findBraceBlock(lines, TS_MAPS[0])
  const outputs = findBraceBlock(lines, TS_MAPS[1])
  if (!args || !outputs || outputs.start !== args.end + 2 || lines[args.end + 1] !== '') return undefined
  const intro = lines.slice(0, args.start).join('\n')
  const example = TS_EXAMPLE.exec(intro)?.[0] ?? ''
  const plain = intro.replace(example, '')
  const tail = lines.slice(outputs.end + 1)
  if (!TS_TEMPLATES.has([plain, tsMaps([], [], '\n'), ...tail].join('\n'))) return undefined

  const inputs = parseTsMembers(lines, args)
  const results = parseTsMembers(lines, outputs)
  if (!inputs || !results || inputs.length !== results.length) return undefined
  let prefix = intro
  const keptArgs = []
  const keptOutputs = []
  const member = ({ start, end }: Span) => lines.slice(start, end + 1).join(eol)
  for (const [index, input] of inputs.entries()) {
    const output = results[index]!
    const name = input.key
    if (output.key !== name || (index > 0 && inputs[index - 1]!.key >= name)) return undefined
    if (!names.has(name)) {
      keptArgs.push(member(input))
      keptOutputs.push(member(output))
      continue
    }
    if (name === 'bash') prefix = plain
    if (!extensions) continue
    const maps = tsMaps([member(input)], [member(output)], eol)
    const note = 'This tool extends the base SDK.' + (name === 'bash' ? example.replaceAll('\n', eol) : '')
    extensions.set(name, [note, '', '```ts', maps, '```'].join(eol))
  }
  return [prefix.replaceAll('\n', eol), tsMaps(keptArgs, keptOutputs, eol), ...tail].join(eol)
}

function linesOnlyRemoved(before: Lines, after: Lines) {
  const pool = new Map<string, number>()
  for (const line of before) pool.set(line, (pool.get(line) ?? 0) + 1)
  for (const line of after) {
    const left = pool.get(line) ?? 0
    if (left === 0) return false
    pool.set(line, left - 1)
  }
  return true
}

function retainedSpansIntact(before: Lines, after: Lines, spans: readonly Span[], drop: ReadonlySet<number>) {
  const beforeDrop = (line: number) => {
    let count = 0
    for (const index of drop) if (index < line) count += 1
    return count
  }
  for (const span of spans) {
    const at = span.start - beforeDrop(span.start)
    const slice = before.slice(span.start, span.end + 1)
    if (after.slice(at, at + slice.length).join('\n') !== slice.join('\n')) return false
  }
  return true
}

function stripTypeScript(lines: Lines, names: ReadonlySet<string>) {
  const parsed = []
  for (const header of TS_MAPS) {
    const block = findBraceBlock(lines, header)
    if (block === undefined) return undefined
    const members = parseTsMembers(lines, block)
    if (members === undefined) return undefined
    parsed.push(members)
  }
  const keysBefore = parsed.map((members) => members.map((member) => member.key))
  const removed = new Set<string>()
  const drop = new Set<number>()
  for (const members of parsed) {
    for (const member of members) {
      if (!names.has(member.key)) continue
      removed.add(member.key)
      for (let line = member.start; line <= member.end; line += 1) drop.add(line)
    }
  }
  if (removed.size === 0) return undefined
  const after = lines.filter((_line, index) => !drop.has(index))
  if (!linesOnlyRemoved(lines, after)) return undefined
  if (!retainedSpansIntact(lines, after, parsed.flat().filter((member) => !names.has(member.key)), drop)) return undefined
  for (const [position, header] of TS_MAPS.entries()) {
    const block = findBraceBlock(after, header)
    if (block === undefined) return undefined
    const members = parseTsMembers(after, block)
    if (members === undefined) return undefined
    const expected = keysBefore[position]!.filter((key) => !names.has(key))
    const actual = members.map((member) => member.key)
    if (actual.length !== expected.length) return undefined
    for (const [index, key] of actual.entries()) if (key !== expected[index]) return undefined
  }
  return after.join('\n')
}

function parsePyMembers(lines: Lines, from: number, to: number) {
  const starts: { line: number; name: string }[] = []
  for (let index = from; index < to; index += 1) {
    const line = lines[index]!
    const member = PY_MEMBER_DEF.exec(line)
    if (member !== null) {
      starts.push({ line: index, name: member[1]! })
      continue
    }
    const subscript = PY_MEMBER_SUBSCRIPT.exec(line)
    if (subscript !== null) {
      const name = decodeQuotedKey(subscript[1]!.slice(1, -1))
      if (typeof name !== 'string' || name.length === 0) return undefined
      starts.push({ line: index, name })
    }
  }
  return starts.map((entry, position) => ({
    ...entry,
    start: entry.line,
    end: (starts[position + 1]?.line ?? to) - 1,
  }))
}

function parsePyClasses(lines: Lines, from: number, to: number) {
  const blocks = []
  for (let index = from; index < to; index += 1) {
    const match = PY_CLASS_HEADER.exec(lines[index]!)
    if (match === null) continue
    let end = index + 1
    while (end < to && lines[end]!.startsWith('    ')) end += 1
    blocks.push({ start: index, end: end - 1, name: match[1]!, base: match[2]! })
    index = end - 1
  }
  return blocks
}

function identifiersOf(text: string, known: ReadonlySet<string>) {
  const found = new Set<string>()
  for (const token of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) if (known.has(token[0])) found.add(token[0])
  return found
}

function stripPython(lines: Lines, names: ReadonlySet<string>) {
  const header = lines.indexOf(PY_PROTOCOL_HEADER)
  const footer = lines.lastIndexOf(PY_FOOTER)
  if (header < 0 || footer <= header) return undefined
  const classRegionStart = lines.findIndex((line) => line.startsWith('from typing import '))
  if (classRegionStart < 0 || classRegionStart >= header) return undefined
  const classes = parsePyClasses(lines, classRegionStart + 1, header)
  if (classes.length === 0) return undefined
  const members = parsePyMembers(lines, header + 1, footer)
  if (members === undefined || members.length === 0) return undefined

  const drop = new Set<number>()
  const removed = new Set<string>()
  const keptMembers = []
  for (const member of members) {
    if (!names.has(member.name)) { keptMembers.push(member); continue }
    removed.add(member.name)
    for (let line = member.start; line <= member.end; line += 1) drop.add(line)
  }
  if (removed.size === 0) return undefined
  const body = lines.slice(header + 1, footer)
  const hadStatement = body.some((line) => PY_MEMBER_DEF.test(line))
  const keptStatement = body.some((line, offset) => !drop.has(header + 1 + offset) && PY_MEMBER_DEF.test(line))
  if (hadStatement && !keptStatement) return undefined

  const keptText = keptMembers.map((member) => lines.slice(member.start, member.end + 1).join('\n')).join('\n')
  const known = new Set(classes.map((block) => block.name))
  const reachable = new Set(PY_PINNED_CLASSES)
  const queue = [...identifiersOf(keptText, known)]
  while (queue.length > 0) {
    const name = queue.pop()!
    if (reachable.has(name)) continue
    reachable.add(name)
    const block = classes.find((item) => item.name === name)
    if (block === undefined) continue
    for (const token of identifiersOf(lines.slice(block.start, block.end + 1).join('\n'), known)) queue.push(token)
  }
  for (const block of classes) {
    if (reachable.has(block.name)) continue
    for (let line = block.start; line <= block.end; line += 1) drop.add(line)
    if (lines[block.end + 1] === '') drop.add(block.end + 1)
  }

  const after = lines.filter((_line, index) => !drop.has(index))
  if (!linesOnlyRemoved(lines, after)) return undefined
  const keptClassSpans = classes.filter((block) => reachable.has(block.name))
  if (!retainedSpansIntact(lines, after, [...keptMembers, ...keptClassSpans], drop)) return undefined
  const tail = after.join('\n')
  for (const name of removed) {
    if (tail.includes(`    async def ${name}(self, args: `)) return undefined
    if (tail.includes(`    # tools[${JSON.stringify(name)}](args: `)) return undefined
  }
  const headerAt = after.indexOf(PY_PROTOCOL_HEADER)
  if (headerAt < 0) return undefined
  const expectedTail = lines.slice(header).filter((_line, offset) => !drop.has(header + offset))
  if (after.slice(headerAt).join('\n') !== expectedTail.join('\n')) return undefined
  const declaredAfter = new Set(parsePyClasses(after, 0, headerAt).map((block) => block.name))
  for (const block of keptClassSpans) if (!declaredAfter.has(block.name)) return undefined
  for (const block of classes) if (!reachable.has(block.name) && declaredAfter.has(block.name)) return undefined
  return tail
}

export function sdkToolNames(text: unknown): string[] {
  if (typeof text !== 'string' || text.length === 0) return []
  const lines = text.split(text.includes('\r\n') ? '\r\n' : '\n')
  try {
    if (lines.includes(TS_MAPS[0]) || lines.includes(TS_MAPS[1])) {
      const names = new Set<string>()
      for (const header of TS_MAPS) {
        const block = findBraceBlock(lines, header)
        if (block === undefined) return []
        const members = parseTsMembers(lines, block)
        if (members === undefined) return []
        for (const member of members) names.add(member.key)
      }
      return [...names]
    }
    const header = lines.indexOf(PY_PROTOCOL_HEADER)
    const footer = lines.lastIndexOf(PY_FOOTER)
    if (header < 0 || footer <= header) return []
    const members = parsePyMembers(lines, header + 1, footer)
    if (members === undefined) return []
    return [...new Set(members.map((member) => member.name))]
  } catch {
    return []
  }
}

export function stripSdkDeclarations(text: string, names: ReadonlySet<string> | readonly string[]) {
  const strip = nameSetOf(names)
  if (strip.size === 0) return text
  if (typeof text !== 'string' || text.length === 0) return text
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(eol)
  const isTs = lines.includes(TS_MAPS[0]) || lines.includes(TS_MAPS[1])
  const isPy = lines.includes(PY_PROTOCOL_HEADER)
  if (isTs === isPy) return text
  try {
    const stripped = isTs
      ? projectTypeScript(lines, strip, eol) ?? stripTypeScript(lines, strip)
      : stripPython(lines, strip)
    return typeof stripped === 'string' ? stripped : text
  } catch {
    return text
  }
}
