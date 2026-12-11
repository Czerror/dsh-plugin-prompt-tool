export interface InstructionBlock {
  action: 'set' | 'replace' | 'remove'
  path: string
  host?: string
  index: number
}

export declare function instructionBlocks(text: string): InstructionBlock[]
