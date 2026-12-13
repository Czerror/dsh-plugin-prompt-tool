import type { Context } from '@deepseek-ai/cordis'
import {
  agentsFileCardSpecs,
  detectAgentsFiles,
  readAgentsFileSnapshot,
  writeAgentsFileChecked,
  type AgentsFileCard,
} from '../../host/agents-cards.ts'
import type { InstructionContextView, InstructionFileSnapshot } from '../../shared/instructions.ts'
import { PRE_STEP_COORDINATOR_SERVICE } from '../../../engine/service-names.mjs'
import { basename } from 'node:path'
import { getRuleEditorMeta } from '../../../engine/rule-spec.mjs'
import { isEditableModuleDir } from '../../host/module-dirs.ts'
import { loadModuleDefinition } from '../../host/module-slices.ts'
import { record as isRecord, ModuleWriteError, revisionOf } from '../../host/module-write.ts'
import { createModuleRule, editModuleRuleContent, editModuleRules, readModuleRules } from '../../host/module-rules.ts'
import { instructionPolicyPath, readInstructionPolicy, writeInstructionPolicy } from '../../host/instructions-policy.ts'
import { BRIDGE_ENDPOINTS, type BridgeValueMap } from '../../shared/bridge-contract.ts'
import { published } from '../../shared/publication.ts'
import type { RulePublicationFields, RuleDefinition, RuleEdit, RuleRevisions } from '../../shared/rules.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import {
  readSessionIdField,
  SHA256_HEX_RE,
  type BridgeRuntime,
} from '../bridge-runtime.ts'

function localAgentCwd(ctx: Context, sessionId: string): string | undefined {
  const agents = (ctx as Context & { get?: (name: string) => unknown }).get?.('agents') as
    | { get?: (id: string) => unknown }
    | undefined
  const agent = agents?.get?.(sessionId) as { session?: { header?: { cwd?: unknown } } } | undefined
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

function withSnapshot(
  card: ReturnType<typeof agentsFileCardSpecs>[number],
  file: InstructionFileSnapshot,
): Record<string, unknown> {
  return {
    ...card,
    ...(file.agentControl === undefined ? {} : { agentControl: file.agentControl }),
    params: {
      ...card.params,
      scope: file.scope,
      file: file.path,
      displayPath: file.displayPath,
      fileId: file.fileId,
      revision: file.revision,
      readStatus: file.status,
      ...(file.message === undefined ? {} : { readMessage: file.message }),
      text: file.text,
    },
  }
}

export async function readInstructions(ctx: Context, sessionId: string | undefined): Promise<BridgeValueMap['instructions']> {
  const { context, files } = await resolveInstructionScope(ctx, sessionId)
  const defaults = agentsFileCardSpecs(files)
  const promptConfigs = files.flatMap((file, index) => {
    const fallback = defaults[index]
    return fallback === undefined ? [] : [withSnapshot(fallback, file)]
  })
  return { promptConfigs, instructions: { context, files, owner: { officialInstructions: null } } }
}

interface ResolvedInstructionScope {
  context: InstructionContextView
  cards: AgentsFileCard[]
  files: InstructionFileSnapshot[]
}

async function resolveInstructionScope(ctx: Context, sessionId: string | undefined): Promise<ResolvedInstructionScope> {
  let sessionCwd = sessionId === undefined ? undefined : localAgentCwd(ctx, sessionId)
  if (sessionCwd === undefined && sessionId !== undefined) {
    const persistence = ctx.get?.('sessionPersistence') as {
      stat(id: string): Promise<{ header: { cwd?: unknown } } | undefined>
    } | undefined
    const storedCwd = (await persistence?.stat(sessionId))?.header.cwd
    if (typeof storedCwd === 'string' && storedCwd.length > 0) sessionCwd = storedCwd
  }
  const cwd = sessionCwd ?? process.cwd()
  const cards = detectAgentsFiles({ cwd })
  const contextId = revisionOf([cwd, ...cards.map((card) => card.fileId)].join('\n')).slice(0, 16)
  let agent: { ctx?: Context; session?: { deriveMessages?: () => unknown } } | undefined
  try {
    agent = sessionId === undefined ? undefined : (ctx.get?.('agents') as { get?: (id: string) => unknown } | undefined)?.get?.(sessionId) as typeof agent
  } catch {}
  let coordinator: { instructionPolicyOf?: (target: unknown, messages?: unknown[]) => Record<string, string[]> | undefined } | undefined
  try { coordinator = agent?.ctx?.get?.(PRE_STEP_COORDINATOR_SERVICE) as typeof coordinator } catch {}
  let localPolicy: Record<string, string[]> | undefined
  let visibleMessages: unknown[] | undefined
  try {
    if (typeof agent?.session?.deriveMessages === 'function') {
      const derived = agent.session.deriveMessages()
      if (Array.isArray(derived)) visibleMessages = derived
    }
  } catch {}
  try {
    if (visibleMessages !== undefined) localPolicy = coordinator?.instructionPolicyOf?.(agent, visibleMessages)
  } catch {}
  const controlledFiles = new Set(Object.keys(localPolicy ?? {}))
  const scopedFiles = cards.map(readAgentsFileSnapshot).map(file => {
    if (localPolicy === undefined) return file
    const controlRules = localPolicy[file.fileId] ?? []
    return controlledFiles.has(file.fileId)
      ? { ...file, agentControl: { enabled: false, controlRules } }
      : { ...file, agentControl: { enabled: true, controlRules: [] } }
  })
  return {
    context: { contextId, cwd, source: sessionCwd === undefined ? 'deploy-cwd' : 'session' },
    cards,
    files: scopedFiles,
  }
}

type InstructionsRuntime = Pick<BridgeRuntime, 'deps' | 'scope' | 'register' | 'gate' | 'schedulePublication'>

export function registerInstructions(runtime: InstructionsRuntime): Array<() => void> {
  return [
    runtime.register(BRIDGE_ENDPOINTS.instructions, { handle: async (tx) => {
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: session.message })
        return
      }
      const dir = runtime.gate(tx, 'instructions').inspect()
      if (dir === undefined) return
      tx.write(200, { ok: true, value: await readInstructions(runtime.scope, session.sessionId) })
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
      tx.write(200, { ok: true, value: { fileId: outcome.fileId, revision: outcome.revision } })
    } }),
    runtime.register(BRIDGE_ENDPOINTS.instructionsPolicy, { handle: async (tx) => {
      const record = tx.record
      const file = instructionPolicyPath()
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
    runtime.register(BRIDGE_ENDPOINTS.rules, { handle: async (tx) => {
      const record = tx.record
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
      const status = (generation: string): RulePublicationFields => {
        const effectiveGenerations = runtime.deps.moduleGenerations?.(moduleId)
        const failure = runtime.deps.publicationFailures?.().find(item => item.moduleId === moduleId
          || (item.moduleId === undefined && effectiveGenerations?.some(agent => agent.generation !== generation)))
        return {
          ...(effectiveGenerations === undefined ? {} : { effectiveGenerations }),
          ...(failure === undefined ? {} : { publicationPending: true, publicationError: failure.message }),
        }
      }
      const retryPublication = async (generation: string): Promise<RulePublicationFields> => {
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
      const schedule = async (deferredGeneration?: string): Promise<RulePublicationFields> => {
        const deferred = deferredGeneration !== undefined && runtime.deps.scheduleRuleAdoption?.(moduleId, deferredGeneration)
        const publication = deferred ? { persisted: true as const } : await runtime.schedulePublication(moduleId)
        const effectiveGenerations = runtime.deps.moduleGenerations?.(moduleId)
        return { ...publication, ...(effectiveGenerations === undefined ? {} : { effectiveGenerations }) }
      }
      const meta = getRuleEditorMeta()
      try {
        if (runtime.gate(tx, 'rules').inspect(writing) === undefined) return
        if (record.refreshOnly === true) {
          if (runtime.gate(tx, 'rules').authorize() === undefined) return
          const committed = readModuleRules(dir)
          if (record.expectedDefinitionRevision !== undefined && record.expectedDefinitionRevision !== committed.definitionRevision) {
            tx.write(409, { ok: false, code: 'rules-conflict', message: '待发布版本已变更，请重新读取当前规则', definitionRevision: committed.definitionRevision, ...status(committed.definitionRevision) })
            return
          }
          const publication = await retryPublication(committed.definitionRevision)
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
          const snapshot = loadModuleDefinition(dir)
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
            tx.write(200, { ok: true, value: { ...committed, meta, ...(createdRuleId === undefined ? {} : { createdRuleId }), ...(error.activationPending === undefined ? {} : { activationPending: error.activationPending }), ...status(committed.definitionRevision), ...published(error.message) } })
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
