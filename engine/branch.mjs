import { record } from './record.mjs'

export const isBranchNode = node => record(node) && node.kind === undefined
  && (node.if !== undefined || node.then !== undefined || node.else !== undefined)

export function conjunction(conditions) {
  if (conditions.length === 0) return undefined
  return conditions.length === 1 ? conditions[0] : { all: [...conditions] }
}

const branchOuters = (node, outer) => ({
  then: node.if === undefined ? outer : [...outer, node.if],
  else: node.if === undefined ? outer : [...outer, { not: node.if }],
})

function walkActions(list, { outer = [], bypass = false, lenient = false, label, branchPath = [] } = {}) {
  if (!Array.isArray(list)) {
    if (!lenient) throw new TypeError(`${label} must be an array`)
    return []
  }
  const out = []
  for (const [index, node] of list.entries()) {
    const at = `${label}[${index}]`
    if (isBranchNode(node)) {
      if (!lenient) {
        if (node.if === undefined) throw new TypeError(`${at}: a branch needs if`)
        if (node.then === undefined) throw new TypeError(`${at}: a branch needs then`)
      }
      const { then: thenOuter, else: elseOuter } = branchOuters(node, outer)
      const thenList = lenient && !Array.isArray(node.then) ? undefined : node.then
      if (thenList !== undefined) {
        out.push(...walkActions(thenList, {
          outer: thenOuter, bypass, lenient, branchPath: [...branchPath, index, 'then'],
          ...(lenient ? {} : { label: `${at}.then` }),
        }))
      }
      const elseList = lenient && !Array.isArray(node.else) ? undefined : node.else
      if (elseList !== undefined) {
        out.push(...walkActions(elseList, {
          outer: elseOuter, bypass, lenient, branchPath: [...branchPath, index, 'else'],
          ...(lenient ? {} : { label: `${at}.else` }),
        }))
      }
      continue
    }
    if (lenient) {
      if (record(node) && typeof node.kind === 'string') out.push({ node, conditions: outer, bypass })
    } else {
      out.push({ node, conditions: outer, bypass, branchPath })
    }
  }
  return out
}

export function expandActions(list, options = {}, label) {
  return walkActions(list, { ...options, lenient: false, label })
}

export function expandActionsLenient(list, options = {}) {
  return walkActions(list, { ...options, lenient: true })
}
