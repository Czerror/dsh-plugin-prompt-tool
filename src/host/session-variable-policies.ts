import { ModuleWriteError } from './module-write.ts'
import { readLegacySoulState } from './soul-state.ts'

const key = 'soul.mark'

export const sessionVariablePolicy = {
  description: `${key} 是限长短状态，更新时间由宿主记录。`,
  validate(values: Record<string, string>) {
    const mark = values[key]
    if (mark !== undefined && (!mark.trim() || mark.length > 512 || Buffer.byteLength(mark) > 2048)) {
      throw new ModuleWriteError('mark长度须为1–512字符且不超过2048字节')
    }
  },
  readLegacy(directory: string, sessionId: string) {
    const { mark, revision } = readLegacySoulState(directory, sessionId)
    const variables: Record<string, string> = {}
    const updatedAt: Record<string, string> = {}
    if (mark) {
      variables[key] = mark.text
      updatedAt[key] = mark.recordedAt
    }
    return { variables, updatedAt, revision }
  },
}
