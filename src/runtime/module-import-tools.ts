import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import type { ModuleToolHost } from './module-tool-target.ts'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import { previewModuleSource, installModulePackage } from '../host/module-package.ts'
import type { AssetFile, AssetImportRequest } from '../shared/asset-transfer.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { ASSET_IMPORT_FIELD_KEYS } from '../shared/asset-transfer.ts'

const IMPORT_TOOL_FIELDS = new Set<string>(ASSET_IMPORT_FIELD_KEYS.filter(key => key !== 'sourceId'))

export function registerModuleImportTools(ctx: Context, host: Pick<ModuleToolHost, 'root' | 'rebuild'>, knowledge?: () => MemoryKnowledgeOwner | undefined): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => toolsCtx.tools.register(defineTool({
    name: MODULE_TOOL_NAMES.import,
    description: [
      '导入原生模块、SillyTavern 预设、角色卡或独立世界书。files 中的路径相对于包根目录，不读取本机路径。targetId 指定目标模块 ID。省略 targetId 时，ID 冲突默认另存。覆盖已有模块须设 overwrite=true。导入不会自动启用模块。',
      '先用 preview=true 预览。按提示用 sourceKind 选择来源类型、用 promptOrderCharacterId 选择顺序组，再预览并核对目标 ID 和转换报告。',
      '返回 ready 后保留原 files 和全部选择，将 sourceDigest 传给 expectedSourceDigest，previewRevision 传给 expectedPreviewRevision，再用 preview=false 提交。',
    ].join('\n'),
    parameters: {
      files: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        path: { type: 'string', required: true }, content: { type: 'string', required: true }, encoding: { type: 'string', enum: ['utf8', 'base64'] },
      } } },
      preview: { type: 'boolean' }, targetId: { type: 'string' }, targetName: { type: 'string' }, overwrite: { type: 'boolean' },
      sourceKind: { type: 'string', enum: ['native-preset', 'native-character', 'st-preset', 'st-character', 'world-book'] },
      promptOrderCharacterId: { type: 'string' }, expectedSourceDigest: { type: 'string' }, expectedPreviewRevision: { type: 'string' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (Object.keys(args).some(key => !IMPORT_TOOL_FIELDS.has(key))) throw new TypeError('模块导入包含未知字段')
      exec.signal.throwIfAborted()
      if (!Array.isArray(args.files)) throw new TypeError('导入文件必须是数组')
      const request = args as AssetImportRequest
      const preview = await previewModuleSource(host.root, args.files as AssetFile[], request, exec.signal)
      if (!('prepared' in preview)) return { ...preview } as unknown as Record<string, ToolExecutionSuccess['value']>
      if (args.preview !== false) return {
        state: 'ready', summary: preview.summary, sourceDigest: preview.sourceDigest, previewRevision: preview.previewRevision,
        ...(preview.prepared.report === undefined ? {} : { report: preview.prepared.report }),
      } as unknown as Record<string, ToolExecutionSuccess['value']>
      const result = await installModulePackage(host.root, preview, request, { preserveAssets: true, signal: exec.signal, knowledge })
      const saved = { state: 'imported', ...result, name: preview.summary.targetName, persisted: true }
      try {
        exec.signal.throwIfAborted()
        await host.rebuild(result.id)
        return { ...saved, publicationPending: false }
      } catch (error) {
        return { ...saved, publicationPending: true, publicationError: `模块已导入，但运行发布失败：${String(error)}` }
      }
    },
  })))
  return () => { void fiber.dispose() }
}
