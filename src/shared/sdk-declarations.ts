import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'

const PREAMBLES = new Set([renderToolsSdk([]), renderToolsSdk([], 'script')])
const EXTENSION = 'This tool extends the base SDK.'
const SECTION = '\n\nAvailable `run_code` tool `'
const BASH_EXAMPLE = / When no separate `bash` [^\n]+\n\n`run_code\(\{ code: "inspect\(await tools\.bash\(\{ [^{}\n]+ \}\)\)", description: "[^"\n]+" \}\)`/
const SIGNATURE = /^([^\n]*)`:\n(?:\n[^\n]+\n)?```ts\ntools(?:\.([A-Za-z_$][A-Za-z0-9_$]*)|\[("(?:[^"\\]|\\.)*")\]): \(args: /

function bindingName(block: string): string | undefined {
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
  return name
}

export function parseSdk(text: string) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const [prefix = '', ...blocks] = text.replaceAll('\r\n', '\n').split(SECTION)
  if (!blocks.length) return undefined
  const example = BASH_EXAMPLE.exec(prefix)?.[0] ?? ''
  const plain = example ? prefix.replace(example, '') : prefix
  if (!PREAMBLES.has(plain) && plain !== EXTENSION) return undefined
  const declarations = new Map<string, string>()
  let previous = ''
  for (const block of blocks) {
    const name = bindingName(block)
    if (!name || name <= previous) return undefined
    declarations.set(name, SECTION + block)
    previous = name
  }
  if (example && !declarations.has('bash')) return undefined
  const restore = (value: string) => eol === '\n' ? value : value.replaceAll('\n', eol)
  function strip(names: ReadonlySet<string>, extensions?: Map<string, string>) {
    if (plain === EXTENSION) return text
    let base = names.has('bash') ? plain : prefix
    let changed = false
    for (const [name, block] of declarations) {
      if (names.has(name)) {
        changed = true
        extensions?.set(name, restore(EXTENSION + (name === 'bash' ? example : '') + block))
      } else base += block
    }
    return changed ? restore(base) : text
  }
  return { names: () => [...declarations.keys()], strip }
}
