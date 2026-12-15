export interface ConfigSequenceLike {
  id: string
  sequence?: number
  order?: number
  sourceModuleId?: string
  ruleId?: string
  ruleActionIndex?: number
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

export function compareConfigSequence(a: ConfigSequenceLike, b: ConfigSequenceLike) {
  const difference = (a.sequence ?? a.order ?? 0) - (b.sequence ?? b.order ?? 0)
  if (difference !== 0) return difference
  if (a.sourceModuleId === undefined && b.sourceModuleId === undefined) return 0
  return compareText(a.sourceModuleId ?? '', b.sourceModuleId ?? '')
    || compareText(a.ruleId ?? a.id, b.ruleId ?? b.id)
    || (a.ruleActionIndex ?? 0) - (b.ruleActionIndex ?? 0)
    || compareText(a.id, b.id)
}

export function compareTextPlacement(a: ConfigSequenceLike & {order: number}, b: ConfigSequenceLike & {order: number}) {
  return a.order - b.order || compareConfigSequence(a, b)
}
