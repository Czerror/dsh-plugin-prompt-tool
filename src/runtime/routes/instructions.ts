/** instructions 域端点：指令文件（AGENTS.md 等）读写、指令策略与声明规则事务。 */
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isEditableModuleDir, packageEngineDir } from '../../host/module-dirs.ts'
import { ensureModuleSlices } from '../../host/module-slices.ts'
import { ModuleWriteError } from '../../host/module-write.ts'
import { createModuleRule, editModuleRuleContent, editModuleRules, readModuleRules } from '../../host/module-rules.ts'
import { refreshRuleYaml } from '../../host/module-rule-yaml.ts'
import { applyRuleYaml, RuleYamlApplyError } from '../../host/module-rule-yaml-apply.ts'
import { readModuleLocalCommitInfo } from '../../host/module-local-state.ts'
import { writeAgentsFileChecked } from '../../host/agents-cards.ts'
import { instructionPolicyPath, readInstructionPolicy, writeInstructionPolicy } from '../../host/instructions-policy.ts'
import { BRIDGE_ENDPOINTS } from '../../shared/bridge-contract.ts'
import { published } from '../../shared/publication.ts'
import type { RulePublicationFields, RuleDefinition, RuleEdit, RuleEditorMeta, RuleRevisions } from '../../shared/rules.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import {
  instructionOwner,
  isRecord,
  mergeInstructionCards,
  readSessionIdField,
  resolveInstructionScope,
  SHA256_HEX_RE,
  type BridgeRuntime,
} from '../bridge-runtime.ts'

/** 本域用到的运行时面：只用这些，不加宽（新域照此声明自己的面）。 */
type InstructionsRuntime = Pick<BridgeRuntime, 'deps' | 'scope' | 'register' | 'gate' | 'schedulePublication'>

/**
 * 规则编辑器元数据（谓词/动作/位置清单）：动态 import 而非静态——`rule-spec.mjs` 是纯 JS，
 * 静态引入会把整个引擎拖进插件的模块图。ESM 自带缓存，这里每次取值不会重复解析。
 */
async function ruleEditorMeta(): Promise<RuleEditorMeta> {
  const { getRuleEditorMeta } = await import(pathToFileURL(join(packageEngineDir(), 'rule-spec.mjs')).href) as { getRuleEditorMeta: () => RuleEditorMeta }
  return getRuleEditorMeta()
}

function publicationStatus(runtime: InstructionsRuntime, moduleId: string, generation: string): RulePublicationFields {
  const effectiveGenerations = runtime.deps.moduleGenerations?.(moduleId)
  const failure = runtime.deps.publicationFailures?.().find(item => item.moduleId === moduleId
    || (item.moduleId === undefined && effectiveGenerations?.some(agent => agent.generation !== generation)))
  return {
    ...(effectiveGenerations === undefined ? {} : { effectiveGenerations }),
    ...(failure === undefined ? {} : { publicationPending: true, publicationError: failure.message }),
  }
}

async function retryPublication(runtime: InstructionsRuntime, moduleId: string, generation: string): Promise<RulePublicationFields> {
  let failure: string | undefined
  try {
    if (runtime.deps.rulesChanged) await runtime.deps.rulesChanged(moduleId, generation)
    else await runtime.deps.overridesChanged?.(moduleId)
  } catch (error) {
    if (error instanceof ModuleWriteError && error.code === 'rules-conflict') throw error
    failure = `规则已保存，运行刷新失败：${String(error)}`
  }
  const effectiveGenerations = runtime.deps.moduleGenerations?.(moduleId)
  if (failure === undefined && effectiveGenerations?.some(agent => agent.generation !== generation)) failure = '规则已保存，仍有 Agent 使用其他提交代'
  return { ...(effectiveGenerations === undefined ? {} : { effectiveGenerations }), ...published(failure) }
}

export function registerInstructions(runtime: InstructionsRuntime): Array<() => void> {
  return [
    runtime.register(BRIDGE_ENDPOINTS.ruleYaml, { handle: async (tx) => {
      const { action, expectedModuleId, files, expectedDefinitionRevision } = tx.record
      if (typeof expectedModuleId !== 'string' || !expectedModuleId
        || (action !== 'refresh' && action !== 'apply' && action !== 'retryPublication')
        || (action === 'apply' ? !Array.isArray(files) || !files.length || !files.every(name => typeof name === 'string') : files !== undefined)
        || (action === 'retryPublication' ? typeof expectedDefinitionRevision !== 'string' || !SHA256_HEX_RE.test(expectedDefinitionRevision) : expectedDefinitionRevision !== undefined)) {
        tx.write(400, { ok: false, code: 'rule-yaml-invalid', message: '规则 YAML 操作、所选文件或发布版本无效' })
        return
      }
      const dir = runtime.gate(tx, 'ruleYaml').authorize()
      if (!dir) return
      const moduleId = basename(dir)
      try {
        if (action === 'retryPublication') {
          const generation = readModuleLocalCommitInfo(dir)?.generation
          if (generation === undefined || generation !== expectedDefinitionRevision) {
            tx.write(409, { ok: false, code: 'rules-conflict', message: '待发布版本已变更，请重新读取', definitionRevision: generation })
            return
          }
          const publication = await retryPublication(runtime, moduleId, generation)
          tx.write(200, { ok: true, value: { files: [], definitionRevision: generation, ...publication } })
          return
        }
        if (action === 'refresh') {
          const snapshot = refreshRuleYaml(dir)
          tx.write(200, { ok: true, value: { ...snapshot, ...publicationStatus(runtime, moduleId, snapshot.definitionRevision) } })
          return
        }
        const result = applyRuleYaml(dir, files as string[])
        const publication = result.changed ? await runtime.schedulePublication(moduleId) : {}
        tx.write(200, { ok: true, value: { ...result, ...publicationStatus(runtime, moduleId, result.definitionRevision), ...publication } })
      } catch (error) {
        if (error instanceof ModuleWriteError) tx.write(error.status, { ok: false, code: error.code, message: error.message,
          ...(error instanceof RuleYamlApplyError ? { conflicts: error.conflicts } : {}) })
        else throw error
      }
    } }),
    runtime.register(BRIDGE_ENDPOINTS.promptConfigs, { handle: async (tx) => {
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: session.message })
        return
      }
      // 实际生效配置 = 模块定义编译出的规则（`rules/` 切片）与指令文件卡；
      // settings 不再承载 promptConfigs（旧覆盖层已退役）。
      const dir = runtime.gate(tx, 'promptConfigs').inspect()
      if (dir === undefined) return
      // 独立文件来源：与 /bootstrap 共用同一读取入口，附正文、字节版本与读取状态。
      const scope = await resolveInstructionScope(runtime.scope, session.sessionId)
      tx.write(200, {
        ok: true,
        value: {
          promptConfigs: mergeInstructionCards(scope.files),
          instructions: { context: scope.context, files: scope.files, owner: instructionOwner() },
        },
      })
    } }),
    runtime.register(BRIDGE_ENDPOINTS.agentsFile, { handle: async (tx) => {
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: session.message })
        return
      }
      const record = tx.record
      const fileId = typeof record.fileId === 'string' ? record.fileId.trim() : ''
      const contextId = typeof record.contextId === 'string' ? record.contextId.trim() : ''
      const content = record.content
      const expectedRevision = record.expectedRevision === null
        ? null
        : (typeof record.expectedRevision === 'string' && record.expectedRevision.length > 0
          ? record.expectedRevision
          : undefined)
      if (fileId === '' || contextId === '' || typeof content !== 'string' || expectedRevision === undefined) {
        tx.write(400, {
          ok: false,
          code: 'settings-rejected',
          message: 'fileId/contextId 必须是非空字符串，content 必须是字符串，expectedRevision 必须是 SHA-256 或 null',
        })
        return
      }
      // 白名单与上下文都由服务端本次重新解析：客户端提交的 contextId 只用于
      // 说明「它是按哪次读取起草的」，过期工作区（切会话/外部改动上下文）一律拒绝。
      const scope = await resolveInstructionScope(runtime.scope, session.sessionId)
      if (contextId !== scope.context.contextId) {
        tx.write(409, {
          ok: false,
          code: 'agents-file-context-stale',
          message: '工作区上下文已变化，未写盘；请重新读取后再保存',
        })
        return
      }
      const file = scope.cards.find((card) => card.fileId === fileId)
      if (file === undefined) {
        tx.write(400, {
          ok: false,
          code: 'settings-rejected',
          message: `unknown agents file: ${fileId}`,
        })
        return
      }
      const outcome = await writeAgentsFileChecked({ file, content, expectedRevision })
      if (!outcome.ok) {
        tx.write(outcome.status, { ok: false, code: outcome.code, message: outcome.message })
        return
      }
      // 正文写入是文件事实，不触发模块重建：运行时下一次读取直接看新文件。
      tx.write(200, { ok: true, value: { fileId: outcome.fileId, revision: outcome.revision } })
    } }),
    runtime.register(BRIDGE_ENDPOINTS.instructionsPolicy, { handle: async (tx) => {
      const record = tx.record
      const file = instructionPolicyPath()
      // 省略 policy = 读取：损坏/版本不认识时带 error 返回，客户端据此禁用保存。
      if (record.policy === undefined) {
        const snapshot = readInstructionPolicy(file)
        tx.write(200, {
          ok: true,
          value: {
            policy: snapshot.policy,
            revision: snapshot.revision,
            exists: snapshot.exists,
            ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
          },
        })
        return
      }
      const expectedRevision = record.expectedRevision === null
        ? null
        : (typeof record.expectedRevision === 'string' && record.expectedRevision.length > 0
          ? record.expectedRevision
          : undefined)
      if (expectedRevision === undefined) {
        tx.write(400, {
          ok: false,
          code: 'instructions-policy-invalid',
          message: 'expectedRevision 必须是 SHA-256 或 null',
        })
        return
      }
      const outcome = writeInstructionPolicy({ file, patch: record.policy, expectedRevision })
      if (!outcome.ok) {
        tx.write(outcome.status, { ok: false, code: outcome.code, message: outcome.message })
        return
      }
      tx.write(200, { ok: true, value: { policy: outcome.policy, revision: outcome.revision, exists: true } })
    } }),
    runtime.register(BRIDGE_ENDPOINTS.triggers, { body: 'none', handle: async (tx) => {
      tx.write(410, { ok: false, code: 'rules-route-retired', message: '声明规则已统一为 rules；请改写旧声明（可由内置技能交给模型迁移）并刷新客户端，使用 /rules 编辑。' })
    } }),
    runtime.register(BRIDGE_ENDPOINTS.rules, { handle: async (tx) => {
      const record = tx.record
      // 声明面只在读侧拦：这次请求要落盘（编辑或刷新发布）就放行，写完 rules 段才存在。
      const writing = record.refreshOnly === true
        || record.expectedRulesAbsent === true
        || record.createRule !== undefined
        || ((record.edits !== undefined || record.activateRuleId !== undefined) && record.validateOnly !== true)
      const dir = runtime.gate(tx, 'rules').inspect(writing)
      if (dir === undefined) return
      if (typeof record.expectedModuleId !== 'string' || record.expectedModuleId === ''
        || (record.edits !== undefined && !Array.isArray(record.edits))
        || (record.activateRuleId !== undefined && (typeof record.activateRuleId !== 'string' || record.activateRuleId.length === 0))
        || (record.validateOnly !== undefined && typeof record.validateOnly !== 'boolean')
        || (record.refreshOnly !== undefined && typeof record.refreshOnly !== 'boolean')
        || (record.expectedDefinitionRevision !== undefined && (record.refreshOnly !== true
          || typeof record.expectedDefinitionRevision !== 'string' || !SHA256_HEX_RE.test(record.expectedDefinitionRevision)))
        || (record.createRule !== undefined && !isRecord(record.createRule))
        || (record.expectedRulesAbsent !== undefined && record.expectedRulesAbsent !== true)
        || (record.refreshOnly === true && (record.edits !== undefined || record.activateRuleId !== undefined || record.validateOnly !== undefined || record.expectedRulesAbsent !== undefined || record.createRule !== undefined))
        || (record.createRule !== undefined && (record.edits !== undefined || record.activateRuleId !== undefined || record.validateOnly !== undefined || record.expectedRevisions !== undefined))
        || (record.expectedRulesAbsent === true && (record.createRule === undefined || record.expectedRevisions !== undefined))) {
        tx.write(400, { ok: false, code: 'rules-invalid', message: '规则请求字段、模块身份或版本格式不合法' })
        return
      }
      const compactEdit = Array.isArray(record.edits) ? record.edits[0] : undefined
      if (record.compactEdit !== undefined && (record.compactEdit !== true || !Array.isArray(record.edits)
        || record.edits.length !== 1 || record.createRule !== undefined || record.activateRuleId !== undefined
        || record.validateOnly !== undefined || record.refreshOnly !== undefined
        || !isRecord(compactEdit) || typeof compactEdit.previousId !== 'string'
        || !isRecord(compactEdit.rule) || typeof compactEdit.rule.id !== 'string'
        || compactEdit.previousId !== compactEdit.rule.id || compactEdit.settingsChanged === true)) {
        tx.write(400, { ok: false, code: 'rules-invalid', message: '紧凑保存只接受单条已存在规则正文编辑' })
        return
      }
      const editing = record.edits !== undefined || record.activateRuleId !== undefined
      if (editing && !isRecord(record.expectedRevisions)) {
        tx.write(400, { ok: false, code: 'rules-invalid', message: '修改规则必须提供读取时的 expectedRevisions' })
        return
      }
      let createdRuleId: string | undefined
      const moduleId = basename(dir)
      const status = (generation: string) => publicationStatus(runtime, moduleId, generation)
      const schedule = async (deferredGeneration?: string): Promise<RulePublicationFields> => {
        const deferred = deferredGeneration !== undefined && runtime.deps.scheduleRuleAdoption?.(moduleId, deferredGeneration)
        const publication = deferred ? { persisted: true as const } : await runtime.schedulePublication(moduleId)
        const effectiveGenerations = runtime.deps.moduleGenerations?.(moduleId)
        return { ...publication, ...(effectiveGenerations === undefined ? {} : { effectiveGenerations }) }
      }
      try {
        const meta = await ruleEditorMeta()
        if (runtime.gate(tx, 'rules').inspect(writing) === undefined) return
        if (record.refreshOnly === true) {
          if (runtime.gate(tx, 'rules').authorize() === undefined) return
          const committed = readModuleRules(dir)
          if (record.expectedDefinitionRevision !== undefined && record.expectedDefinitionRevision !== committed.definitionRevision) {
            tx.write(409, { ok: false, code: 'rules-conflict', message: '待发布版本已变更，请重新读取当前规则', definitionRevision: committed.definitionRevision, ...status(committed.definitionRevision) })
            return
          }
          const publication = await retryPublication(runtime, moduleId, committed.definitionRevision)
          tx.write(200, { ok: true, value: { ...committed, meta, ...publication } })
          return
        }
        if (record.compactEdit === true) {
          const { deferUntilRequest, ...saved } = editModuleRuleContent(dir, (record.edits as RuleEdit[])[0]!, record.expectedRevisions as Partial<RuleRevisions>)
          const publication = await schedule(deferUntilRequest === true ? saved.definitionRevision : undefined)
          tx.write(200, { ok: true, value: { ...saved, meta, ...publication } })
          return
        }
        const candidate = record.createRule !== undefined
          ? (() => {
            const created = createModuleRule(dir, { rule: record.createRule as unknown as RuleDefinition, ...(record.expectedRulesAbsent === true ? { expectedRulesAbsent: true } : {}) })
            createdRuleId = created.createdRuleId
            return created.snapshot
          })()
          : editing ? editModuleRules(dir, {
          expectedRevisions: record.expectedRevisions as Partial<RuleRevisions>,
          ...(record.edits === undefined ? {} : { edits: record.edits as RuleEdit[] }),
          ...(record.activateRuleId === undefined ? {} : { activateRuleId: record.activateRuleId as string }),
          ...(record.validateOnly === undefined ? {} : { validateOnly: record.validateOnly as boolean }),
        }) : isEditableModuleDir(dir) ? readModuleRules(dir) : (() => {
          const snapshot = ensureModuleSlices(dir, { writable: false })
          return { definitionRevision: snapshot.revision, rules: snapshot.rules, revisions: snapshot.revisions }
        })()
        const publication = writing ? await schedule() : status(candidate.definitionRevision)
        tx.write(200, { ok: true, value: { ...candidate, meta, ...(createdRuleId === undefined ? {} : { createdRuleId }), ...publication } })
      } catch (error) {
        if (error instanceof ModuleWriteError) {
          createdRuleId ??= error.createdRuleId
          if (record.refreshOnly === true && error.code === 'rules-conflict') {
            const committed = readModuleRules(dir)
            tx.write(409, { ok: false, code: error.code, message: error.message, definitionRevision: committed.definitionRevision, ...status(committed.definitionRevision) })
            return
          }
          if (error.persisted) {
            const committed = readModuleRules(dir)
            tx.write(200, { ok: true, value: { ...committed, meta: await ruleEditorMeta(), ...(createdRuleId === undefined ? {} : { createdRuleId }), ...(error.activationPending === undefined ? {} : { activationPending: error.activationPending }), ...status(committed.definitionRevision), ...published(error.message) } })
            return
          }
          tx.write(error.status, { ok: false, code: error.code, message: error.message })
          return
        }
        if (writeLayerSettingsError(tx.write, error)) return
        tx.write(500, { ok: false, code: 'rules-failed', message: String((error as Error).message ?? error) })
      }
    } }),
  ]
}
