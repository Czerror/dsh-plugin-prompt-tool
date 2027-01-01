import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'

const PREAMBLES = new Set([renderToolsSdk([]), renderToolsSdk([], 'script')])
const EXTENSION = 'This tool extends the base SDK.'
const FENCE_END = '\n```'
const TYPE_FENCE = '\n\n```ts\n'
const SECTION = '\n\nAvailable `run_code` tool `'
const BASH_EXAMPLE = / When no separate `bash` [^\n]+\n\n`run_code\(\{ code: "inspect\(await tools\.bash\(\{ [^{}\n]+ \}\)\)", description: "[^"\n]+" \}\)`/
const SIGNATURE = /^([^\n]*)`:\n(?:\n[^\n]+\n)?```ts\ntools(?:\.([A-Za-z_$][A-Za-z0-9_$]*)|\[("(?:[^"\\]|\\.)*")\]): \(args: /

function binding(block: string) {
  const match = SIGNATURE.exec(block)
  if (!match || block.includes('\n```\n')) return undefined
  const signature = block.slice(match[0].length)
  const arrow = signature.indexOf(') => Promise<')
  if (arrow <= 0 || !signature.endsWith('>\n```') || signature.slice(arrow) === ') => Promise<>\n```') return undefined
  let name = match[2]
  if (name === undefined) {
    try {
      name = JSON.parse(match[3]!)
    } catch {
      return undefined
    }
  }
  if (!name || name.replace(/\s+/g, ' ').trim().replaceAll('`', '\\`') !== match[1]) return undefined
  return { name, block: SECTION + block, output: signature.slice(arrow) }
}

function collectTypes(code: string, names: Set<string>) {
  // Only identifiers in type positions count. Property keys, literal values and JSDoc can contain the same text.
  for (const match of code.matchAll(/"(?:\\.|[^"\\])*"|\/\*\*.*?\*\/|(Sdk[\w$]+)(?![\w$]|\??:)/g)) {
    if (match[1]) names.add(match[1])
  }
}

export function parseSdk(text: string) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const [prefix = '', ...blocks] = text.replaceAll('\r\n', '\n').split(SECTION)
  if (!blocks.length) return undefined
  const aliases = new Map<string, string>()
  const types = /(\n\n```ts\n|\n\n)(type Sdk[\s\S]+)\n```$/.exec(prefix)
  const header = types ? prefix.slice(0, types.index) + (types[1] === TYPE_FENCE ? '' : FENCE_END) : prefix
  const example = BASH_EXAMPLE.exec(header)?.[0] ?? ''
  const plain = example ? header.replace(example, '') : header
  if (!PREAMBLES.has(plain) && plain !== EXTENSION) return undefined
  if (types) {
    for (const declaration of types[2]!.split('\n\n')) {
      const name = /^type (Sdk[A-Za-z_$][\w$]*) = ./.exec(declaration)?.[1]
      if (!name || aliases.has(name) || declaration.includes(FENCE_END)) return undefined
      aliases.set(name, declaration)
    }
  }
  const declarations = new Map<string, { block: string; output: string }>()
  let previous = ''
  for (const block of blocks) {
    const entry = binding(block)
    if (!entry || entry.name <= previous) return undefined
    declarations.set(entry.name, entry)
    previous = entry.name
  }
  if (example && !declarations.has('bash')) return undefined
  const restore = (value: string) => eol === '\n' ? value : value.replaceAll('\n', eol)
  function typeDeclarations(used: Set<string>, inherited?: ReadonlySet<string>) {
    // A union can reference other named unions. Emit them in the host's original order.
    for (const name of used) {
      const declaration = aliases.get(name)
      if (declaration && !inherited?.has(name)) collectTypes(declaration, used)
    }
    return [...aliases].filter(([name]) => used.has(name) && !inherited?.has(name)).map(([, value]) => value).join('\n\n')
  }
  function strip(names: ReadonlySet<string>, extensions?: Map<string, string>) {
    if (plain === EXTENSION) return text
    let base = names.has('bash') ? plain : header
    const resident = new Set<string>()
    if (aliases.size) {
      for (const [name, { output }] of declarations) if (!names.has(name)) collectTypes(output, resident)
      const shared = typeDeclarations(resident)
      if (shared) base = base.slice(0, -FENCE_END.length) + '\n\n' + shared + FENCE_END
    }
    let changed = false
    for (const [name, { block, output }] of declarations) {
      if (!names.has(name)) {
        base += block
        continue
      }
      changed = true
      if (!extensions) continue
      let intro = EXTENSION + (name === 'bash' ? example : '')
      if (aliases.size) {
        const refs = new Set<string>()
        collectTypes(output, refs)
        const local = typeDeclarations(refs, resident)
        if (local) intro += TYPE_FENCE + local + FENCE_END
      }
      extensions.set(name, restore(intro + block))
    }
    return changed ? restore(base) : text
  }
  return { names: () => [...declarations.keys()], strip }
}
