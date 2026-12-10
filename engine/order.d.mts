export interface ConfigSequenceLike {
  id: string
  sequence?: number
  order?: number
  sourceModuleId?: string
  ruleId?: string
  ruleActionIndex?: number
}

export function compareConfigSequence(a: ConfigSequenceLike, b: ConfigSequenceLike): number
