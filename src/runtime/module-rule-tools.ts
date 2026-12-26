import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { editModuleRules, readModuleRules } from '../host/module-rules.ts'
import type { ModuleRuleEditRequest, ModuleRulesSnapshot } from '../host/module-rules.ts'
import { loadModuleDefinition } from '../host/module-slices.ts'
import { ModuleWriteError, rulesConflict } from '../host/module-write.ts'
import { SHA256_HEX_RE } from './bridge-request-shape.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { MAX_BRIDGE_BODY_BYTES } from '../shared/bridge-contract.ts'
import { getRuleEditorMeta } from '../engine/rule-spec.ts'

const schema = {
  type: 'object', additionalProperties: false,
  properties: {
    moduleId: { type: 'string', required: true }, rules: { type: 'array', required: true, items: { type: 'json' } },
    revisions: { type: 'object', additionalProperties: true, required: true }, meta: { type: 'object', additionalProperties: true, required: true },
    persisted: { type: 'boolean' }, publicationPending: { type: 'boolean' }, publicationError: { type: 'string' },
    definitionRevision: { type: 'string' }, activationPending: { type: 'string' },
  },
} as const
type Result = InferValue<typeof schema>
const result = (moduleId: string, state: ModuleRulesSnapshot, status = {}): Result => ({ moduleId, ...state, meta: getRuleEditorMeta(), ...status }) as unknown as Result
const allowed = (args: object, keys: string[]): void => {
  if (Object.keys(args).some(key => !keys.includes(key))) throw new ModuleWriteError('规则工具含未知字段')
  if (Buffer.byteLength(JSON.stringify(args)) > MAX_BRIDGE_BODY_BYTES) throw new ModuleWriteError('规则工具请求超过大小限制')
}

export function registerModuleRuleTools(ctx: Context, host: ModuleToolHost): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => {
    const read = toolsCtx.tools.register(defineTool({
        name: MODULE_TOOL_NAMES.rulesRead,
      description: '读取目标模块的完整规则树、各部分版本 revisions 及引擎动作和条件目录。编辑前先读取，保留未修改的条件、then/else、动作和参数。',
      parameters: { moduleId: MODULE_ID_PARAM },
      output: { schema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        allowed(args, ['moduleId'])
        exec.signal.throwIfAborted()
        const target = host.target(exec, args.moduleId)
        return result(target.id, readModuleRules(target.dir))
      },
    }))
    const edit = toolsCtx.tools.register(defineTool({
        name: MODULE_TOOL_NAMES.rulesEdit,
      description: [
        '编辑目标模块的规则。将读取结果的 revisions 传给 expectedRevisions。validateOnly=true 只校验。',
        'edits 每项传原规则 ID previousId 和完整 rule。新增用 previousId=null，删除用 rule=null。修改已有规则的 enabled、group、groupScope 或 exclusive 时传 settingsChanged=true，否则保留原设置。',
        '用 activateRuleId 启用规则。互斥组会停用同组其他规则，跨模块组还会影响其他已启用模块。',
        '返回 activationPending 时，用返回的 revisions 和该规则 ID 重试启用。仅发布失败时用 refreshOnly=true，把返回的 revisions 和 definitionRevision 分别传给 expectedRevisions 和 expectedDefinitionRevision。两种重试都不再提交 edits。',
        '旧调用只核对传入的分项版本，不能识别纯注释改动。',
      ].join('\n'),
      parameters: {
        moduleId: MODULE_ID_PARAM,
        expectedRevisions: { type: 'object', additionalProperties: true, required: true },
        expectedDefinitionRevision: { type: 'string' },
        edits: { type: 'array', items: { type: 'json' } },
        activateRuleId: { type: 'string' }, validateOnly: { type: 'boolean' }, refreshOnly: { type: 'boolean' },
      },
      output: { schema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        allowed(args, ['moduleId', 'expectedRevisions', 'expectedDefinitionRevision', 'edits', 'activateRuleId', 'validateOnly', 'refreshOnly'])
        const { moduleId, refreshOnly, expectedDefinitionRevision, ...request } = args
        if (expectedDefinitionRevision !== undefined && (refreshOnly !== true || !SHA256_HEX_RE.test(expectedDefinitionRevision))) {
          throw new ModuleWriteError('expectedDefinitionRevision 仅用于重试发布，须为 SHA-256 摘要')
        }
        if (refreshOnly === true && (request.edits !== undefined || request.activateRuleId !== undefined || request.validateOnly !== undefined)) throw new ModuleWriteError('refreshOnly 不能混用规则修改或候选校验')
        if (refreshOnly !== true && request.edits === undefined && request.activateRuleId === undefined) throw new ModuleWriteError('规则事务需要 edits 或 activateRuleId')
        exec.signal.throwIfAborted()
        const target = host.target(exec, moduleId)
        let state: ModuleRulesSnapshot
        try {
          state = editModuleRules(target.dir, refreshOnly === true
            ? { expectedRevisions: request.expectedRevisions, edits: [], validateOnly: true } as ModuleRuleEditRequest
            : request as unknown as ModuleRuleEditRequest)
        }
        catch (error) {
          if (!(error instanceof ModuleWriteError) || !error.persisted) throw error
          const saved = loadModuleDefinition(target.dir)
          return result(target.id, { definitionRevision: saved.revision, rules: saved.rules, revisions: saved.revisions }, { persisted: true, publicationPending: true, publicationError: error.message, ...(error.activationPending === undefined ? {} : { activationPending: error.activationPending }) })
        }
        if (request.validateOnly === true) return result(target.id, state)
        if (refreshOnly) {
          const { rules, settings, variables } = request.expectedRevisions
          if (expectedDefinitionRevision !== undefined && expectedDefinitionRevision !== state.definitionRevision
            || settings !== undefined && settings !== state.revisions.settings
            || variables !== undefined && variables !== state.revisions.variables
            || Object.entries(rules ?? {}).some(([id, revision]) => revision !== state.revisions.rules[id])) {
            throw rulesConflict('待发布版本已变更，请重新读取当前规则')
          }
        }
        try {
          exec.signal.throwIfAborted()
          await host.rebuild(target.id, refreshOnly ? state.definitionRevision : undefined)
          return result(target.id, state, { persisted: true, publicationPending: false })
        } catch (error) {
          if (refreshOnly && error instanceof ModuleWriteError && error.code === 'rules-conflict') throw error
          return result(target.id, state, { persisted: true, publicationPending: true, publicationError: `规则已保存，但运行发布失败：${String(error)}` })
        }
      },
    }))
    return () => { read(); edit() }
  })
  return () => { void fiber.dispose() }
}
