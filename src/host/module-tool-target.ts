import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { assertModuleDirectory } from './module-install.ts'

export interface ModuleToolTarget {
  id: string
  root: string
  dir: string
}

export interface ModuleToolHost {
  root: string
  target: (exec: ToolExecution, moduleId: string | undefined) => ModuleToolTarget
  rebuild: (id: string) => Promise<void>
}

export const MODULE_ID_PARAM = {
  type: 'string',
  description: '本次读写的模块 id（模块存储根下 module.yml 所在目录名）。不传即没有目标，直接拒绝——本工具不会替你挑一个模块。',
} as const

export function resolveModuleToolTarget(
  exec: ToolExecution, root: string, moduleIdsOf: (sessionId: string) => readonly string[], moduleId: string | undefined,
): ModuleToolTarget {
  const id = typeof moduleId === 'string' ? moduleId.trim() : ''
  if (id.length === 0) {
    const agent = exec.agent
    const candidates = agent === undefined ? [] : moduleIdsOf(agent.id)
    throw new Error(candidates.length === 0
      ? '没有声明模块目标：请在 moduleId 参数里指定要读写的模块 id'
      : `没有声明模块目标：请在 moduleId 参数里指定要读写的模块 id（本 Agent 已启用：${candidates.join('、')}）`)
  }
  return { id, root, dir: assertModuleDirectory(root, id) }
}
