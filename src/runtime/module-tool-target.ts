import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { assertModuleDirectory } from '../host/module-install.ts'

interface ModuleToolTarget {
  id: string
  root: string
  dir: string
}

export interface ModuleToolHost {
  root: string
  target: (exec: ToolExecution, moduleId: string | undefined) => ModuleToolTarget
  rebuild: (id: string, expectedDefinitionRevision?: string) => Promise<void>
}

export const MODULE_ID_PARAM = {
  type: 'string',
  required: true,
  description: '目标模块的 ID，即模块存储根目录下的模块目录名。',
} as const

export function resolveModuleToolTarget(
  exec: ToolExecution, root: string, moduleIdsOf: (sessionId: string) => readonly string[], moduleId: string | undefined,
): ModuleToolTarget {
  const id = typeof moduleId === 'string' ? moduleId.trim() : ''
  if (id.length === 0) {
    const agent = exec.agent
    const candidates = agent === undefined ? [] : moduleIdsOf(agent.id)
    throw new Error(candidates.length === 0
      ? '请在 moduleId 中填写目标模块的 ID。'
      : `请在 moduleId 中填写目标模块的 ID。当前 Agent 已启用的模块有 ${candidates.join('、')}。`)
  }
  return { id, root, dir: assertModuleDirectory(root, id) }
}
