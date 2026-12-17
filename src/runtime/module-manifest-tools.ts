import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { runModuleManifest } from '../host/module-manifest.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'

const ACTIONS = ['next', 'check', 'apply'] as const
type ManifestAction = (typeof ACTIONS)[number]

export function registerModuleManifestTools(ctx: Context, host: Pick<ModuleToolHost, 'target'>): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => toolsCtx.tools.register(defineTool({
    name: MODULE_TOOL_NAMES.manifest,
    description: '执行目标模块的 assets/manifest.yml。next 依次检查 dirs、files 和 checks，返回首个未通过项。check 仅返回 checks 的全部检查结果。apply 在 data/ 下补齐缺失的目录和文件，不覆盖、不删除。from 只能引用 assets/ 下的文件。',
    parameters: {
      moduleId: MODULE_ID_PARAM,
      action: { type: 'string', enum: [...ACTIONS], required: true },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          ok: { type: 'boolean', required: true },
          entries: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (Object.keys(args).some(key => !['moduleId', 'action'].includes(key))) throw new TypeError('模块清单工具含未知字段')
      if (typeof args.action !== 'string' || !ACTIONS.includes(args.action as ManifestAction)) {
        throw new TypeError('action 必须是 next、check 或 apply')
      }
      exec.signal?.throwIfAborted()
      const result = runModuleManifest(host.target(exec, args.moduleId).dir, args.action as ManifestAction)
      return { action: result.action, ok: result.ok, entries: result.entries as unknown as Record<string, ToolExecutionSuccess['value']>[] }
    },
  })))
  return () => { void fiber.dispose() }
}
