export interface ConfigSequenceLike {
  id: string
  sequence?: number
  order?: number
  moduleId?: string
  ruleId?: string
  ruleActionIndex?: number
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

export function compareConfigSequence(a: ConfigSequenceLike, b: ConfigSequenceLike) {
  const difference = (a.sequence ?? a.order ?? 0) - (b.sequence ?? b.order ?? 0)
  if (difference !== 0) return difference
  if (a.moduleId === undefined && b.moduleId === undefined) return 0
  return compareText(a.moduleId ?? '', b.moduleId ?? '')
    || compareText(a.ruleId ?? a.id, b.ruleId ?? b.id)
    || (a.ruleActionIndex ?? 0) - (b.ruleActionIndex ?? 0)
    || compareText(a.id, b.id)
}

export function compareTextPlacement(a: ConfigSequenceLike & {order: number}, b: ConfigSequenceLike & {order: number}) {
  return (a.sequence ?? a.order) - (b.sequence ?? b.order) || a.order - b.order || compareConfigSequence(a, b)
}
