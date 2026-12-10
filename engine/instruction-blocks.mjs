const ACTIONS = {
  'Instructions from:': 'set',
  'Additional instructions from:': 'set',
  'Updated instructions from:': 'replace',
  'Instructions removed:': 'remove',
}

const HEADING_RE = new RegExp('^(' + Object.keys(ACTIONS).join('|') + ') ([^\r\n]+)\r?$', 'gm')

export function instructionBlocks(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  return [...text.matchAll(HEADING_RE)].map(match => ({
    action: ACTIONS[match[1]],
    path: match[2],
    index: match.index,
  }))
}
