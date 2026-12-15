export interface InstructionBlock {
  action: 'set' | 'replace' | 'remove'
  path: string
  host?: string
  index: number
}

const ACTIONS = {
  'Instructions from:': 'set',
  'Additional instructions from:': 'set',
  'Updated instructions from:': 'replace',
  'Instructions removed:': 'remove',
} as const

const HEADING_RE = new RegExp('^(' + Object.keys(ACTIONS).join('|') + ') ([^\r\n]+?)(?: on host ("(?:[^"\\\\]|\\\\.)*"))?\r?$', 'gm')

export function instructionBlocks(text: string): InstructionBlock[] {
  if (typeof text !== 'string' || text.length === 0) return []
  return [...text.matchAll(HEADING_RE)].map(match => {
    let host: string | undefined
    if (match[3] !== undefined) {
      try { host = JSON.parse(match[3]) } catch {}
    }
    return {
      action: ACTIONS[match[1] as keyof typeof ACTIONS],
      path: match[2]!,
      ...(host === undefined ? {} : { host }),
      index: match.index,
    }
  })
}
