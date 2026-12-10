import { stringList } from '../fields.mjs'
export const RUN_CODE = 'run_code'

export const NAME_LIST = stringList({ as: 'set', dedupe: true, allowEmpty: true })

export const labelOf = (action) => (typeof action?.id === 'string' && action.id.length > 0 ? action.id : String(action?.kind ?? 'action'))

export function createMask(source, label, plugin, allowExtra) {
  const allow = NAME_LIST.parse(source?.allow, plugin, `${label}.allow`)
  const deny = NAME_LIST.parse(source?.deny, plugin, `${label}.deny`)
  if (allow === undefined && deny === undefined && allowExtra === undefined) {
    throw new TypeError(`${plugin}: ${label} needs allow and/or deny — 空名单无法表达「剔哪些工具」`)
  }
  if (deny?.has(RUN_CODE)) {
    throw new TypeError(`${plugin}: ${label}.deny must not name the reserved ${RUN_CODE} transport — it is the only callable entry of the PTC presentation`)
  }
  return {
    allow,
    deny,
    allowExtra,
    requireMatch: source?.requireMatch === true,
    blocks: (toolName, extra = allowExtra) => {
      if (typeof toolName !== 'string' || toolName.length === 0) return false
      if (toolName === RUN_CODE) return false
      if (deny !== undefined && deny.has(toolName)) return true
      if (extra?.has(toolName) === true) return false
      return (allow !== undefined || allowExtra !== undefined) && allow?.has(toolName) !== true
    },
  }
}

export function toolSurfacePlan(mask, available) {
  const required = mask.requireMatch
    ? [...new Set(mask.allow ?? [])].filter((name) => name !== RUN_CODE && !mask.blocks(name))
    : []
  const missing = required.filter((name) => !available.has(name))
  return { failOpen: required.length > 0 && missing.length === required.length, missing }
}

export function requireString(value, label, plugin) {
  if (typeof value !== 'string') throw new TypeError(`${plugin}: ${label} must be a string`)
  return value
}
