export interface InstructionBlock {
  action: 'set' | 'replace' | 'remove'
  path: string
  index: number
}

export declare function instructionBlocks(text: string): InstructionBlock[]
