import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { appendModuleLine, readModuleFile } from '../host/module-files.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { assertSoulFileAccess, captureSoulPermissions } from './soul-knowledge.ts'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import { resolveModuleReadPath } from '../host/module-file-path.ts'

const PATH_PARAM = {
  type: 'string',
  required: true,
  description: '相对于目标模块目录的文件路径。',
} as const

export function registerModuleFileTools(ctx: Context, host: Pick<ModuleToolHost, 'target'>, knowledge?: () => SoulKnowledgeOwner | undefined): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => {
    const disposers = [
      toolsCtx.tools.register(defineTool({
        name: MODULE_TOOL_NAMES.fileRead,
        description: '读取目标模块的 UTF-8 文件。memory.md 和 assets/ 上限为 1 MiB，data/ 为 8 MiB。assets/ 优先读取用户文件，缺失时查找同 ID 内置模块。每次读取最新内容，文件缺失返回空串，超限或编码不符时报错。受管资料须在当前会话获授权。启用共享记忆后，账本请用 soul_ledger 读取；本工具不能读取受控 SELF 快照和私有摘要。文件不会自动注入规则。',
        parameters: { moduleId: MODULE_ID_PARAM, path: PATH_PARAM },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              content: { type: 'string', required: true },
              bytes: { type: 'number', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: value.content }],
        },
        execute: async (args, exec) => {
          if (Object.keys(args).some(key => !['moduleId', 'path'].includes(key))) throw new TypeError('模块文件读取含未知字段')
          if (typeof args?.path !== 'string' || args.path.trim().length === 0) throw new TypeError('模块文件读取需要非空 path')
          exec.signal?.throwIfAborted()
          const target = host.target(exec, args.moduleId)
          if (knowledge && !knowledge()) throw new Error('知识来源授权持久状态不可用')
          const owner = knowledge?.(), sessionId = exec.agent?.session.id
          const read = () => {
            exec.signal?.throwIfAborted()
            if (knowledge?.() !== owner || host.target(exec, args.moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('模块文件读取来源或会话已变化')
            assertSoulFileAccess(exec.agent, target.id, args.path)
            owner?.assertFile(target.dir, resolveModuleReadPath(target.dir, args.path, ['assets', 'data'], { allowRootMemory: true }), sessionId)
            return readModuleFile(target.dir, args.path)
          }
          if (!owner || owner.bindingState(target.dir) === 'unbound') return read()
          const { permissions, verify } = captureSoulPermissions(exec.agent, target.id, ['memory', 'evidence'])
          const scope = { directory: target.dir, sessionId: sessionId ?? '', permissions }
          const authorizedRead = () => { verify(); return read() }
          const sessionIds = owner.fileEvidence(target.dir, resolveModuleReadPath(target.dir, args.path, ['assets', 'data'], { allowRootMemory: true }))
          return sessionIds.length
            ? owner.withEvidence([{ ...scope, sessionIds }], exec.signal, authorizedRead)
            : owner.withProject([scope], exec.signal, authorizedRead)
        },
      })),
      toolsCtx.tools.register(defineTool({
        name: MODULE_TOOL_NAMES.fileAppend,
        description: '向目标模块的 memory.md 或 data/ 文件追加内容。content 传纯文本，entry 传 JSON 对象并序列化为一行，二选一。空白文本不写入。单次追加上限为 1 MiB，memory.md 文件上限为 1 MiB，data/ 文件上限为 8 MiB。assets/ 和受管知识资料不能追加。追加账本请用 soul_ledger。操作不修改规则，也不重新装配模块。',
        parameters: {
          moduleId: MODULE_ID_PARAM,
          path: PATH_PARAM,
          content: { type: 'string' },
          entry: { type: 'object', additionalProperties: true },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: { appended: { type: 'boolean', required: true }, path: { type: 'string', required: true } },
          },
          render: (_args, value) => [{ type: 'text', text: `${value.appended ? '已追加' : '空内容未追加'} ${value.path}` }],
        },
        execute: async (args, exec) => {
          if (Object.keys(args).some(key => !['moduleId', 'path', 'content', 'entry'].includes(key))) throw new TypeError('模块文件追加含未知字段')
          if (typeof args?.path !== 'string' || args.path.trim().length === 0) throw new TypeError('模块文件追加需要非空 path')
          const hasContent = args.content !== undefined
          const hasEntry = args.entry !== undefined
          if (hasContent === hasEntry) throw new TypeError('模块文件追加需要 content 或 entry 之一，不能同时给')
          const target = host.target(exec, args.moduleId)
          if (knowledge && !knowledge()) throw new Error('知识来源授权持久状态不可用')
          assertSoulFileAccess(exec.agent, target.id, args.path)
          knowledge?.()?.assertFile(target.dir, resolveModuleReadPath(target.dir, args.path, ['assets', 'data'], { allowRootMemory: true }), exec.agent?.session.id, true)
          exec.signal?.throwIfAborted()
          let line: string
          if (hasContent) {
            if (typeof args.content !== 'string') throw new TypeError('content 必须是字符串')
            if (args.content.trim().length === 0) return { appended: false, path: args.path }
            line = args.content
          } else {
            if (args.entry === null || typeof args.entry !== 'object' || Array.isArray(args.entry)) throw new TypeError('entry 必须是 JSON 对象')
            line = JSON.stringify(args.entry)
          }
          appendModuleLine(target.dir, args.path, line)
          return { appended: true, path: args.path }
        },
      })),
    ]
    return () => { for (const dispose of disposers) dispose() }
  })
  return () => { void fiber.dispose() }
}
