import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { ModelDetection } from './models.ts'
import type { RuleDefinition } from '../shared/rules.ts'
import { readModuleRules, editModuleRules } from '../host/module-rules.ts'
import { failureReason, ModuleWriteError } from '../host/module-write.ts'
import { effectiveModuleParams, resolveModuleFacts, resolveModuleParams } from '../host/module-params.ts'
import { loadModuleMetadataSpec } from '../host/module-spec.ts'
import { ENGINE_PARAM_DEFINITIONS, parameterName, type EngineParamKey } from '../shared/capabilities/setting-definitions.ts'
import { runModuleDataImport, type ModuleDataImportRequest } from '../host/module-data-import.ts'
import type { SoulKnowledgeOwner, SoulKnowledgeRequest } from '../host/soul-knowledge.ts'
import { SOUL_SELF_SERVICE } from '../engine/service-names.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { readSoulUpgradePreview } from '../host/soul-upgrade.ts'
import { moduleImportPreview } from '../host/module-package.ts'
import { userModulesDir } from '../host/module-dirs.ts'

const TUI_PARAM_SWITCHES = Object.entries(ENGINE_PARAM_DEFINITIONS)
  .filter(([, definition]) => definition.kind === 'boolean').map(([key]) => key)

function readModuleParams(moduleDir: string | undefined): Record<string, unknown> {
  if (moduleDir === undefined || moduleDir.length === 0) return {}
  try {
    const spec = loadModuleMetadataSpec(moduleDir)
    const params = resolveModuleParams(spec)
    return effectiveModuleParams(params, resolveModuleFacts(spec, params, moduleDir))
  } catch {
    return {}
  }
}

function renderTuiStatus(enabledModules: readonly string[], modelsAvailable: boolean, params: Record<string, unknown>, rules: RuleDefinition[], moduleId: string | undefined): string {
  const onOff = (value: boolean): string => value ? '开' : '关'
  const paramBoolean = (key: string): boolean => (params[key] ?? ENGINE_PARAM_DEFINITIONS[key as EngineParamKey]?.defaultValue) === true
  const lines = [
    '提示词工具状态',
    `module                  ${moduleId ?? '（用 module <ID> 选择模块）'}`,
    `enabledModules          ${enabledModules.length ? enabledModules.join('、') : '（无）'}`,
    ...TUI_PARAM_SWITCHES.map(key => {
      return `${key.padEnd(22)}${onOff(paramBoolean(key))}  ${key}（模块）`
    }),
    `  modelsAvailable         ${modelsAvailable ? '是' : '否（未检测到模型服务商）'}`,
    '规则（条件 → 动作）',
  ]
  for (const rule of rules) {
    lines.push(`${('config ' + rule.id).padEnd(22)}${onOff(rule.enabled !== false)}  ${rule.then.map(action => action.kind).join(' → ')}`)
  }
  return lines.join('\n')
}

function renderConfigDetail(id: string, rules: RuleDefinition[]): string {
  const rule = rules.find(item => item.id === id)
  return rule === undefined ? `未找到规则 ${id}` : JSON.stringify(rule, null, 2)
}

function parseTuiBoolean(token: string | undefined, current: boolean): boolean | undefined {
  if (token === 'on') return true
  if (token === 'off') return false
  if (token === 'toggle') return !current
  return undefined
}

type CommandAction = 'on' | 'off' | 'toggle'

function asCommandAction(token: string): CommandAction | undefined {
  return token === 'on' || token === 'off' || token === 'toggle' ? token : undefined
}

function parseIdentifierAndAction(
  tokens: readonly string[],
  exists: (id: string) => boolean,
): { id: string; action?: CommandAction } {
  if (tokens.length === 0) return { id: '' }
  const last = tokens[tokens.length - 1]
  const action = asCommandAction(last ?? '')
  if (action !== undefined && tokens.length >= 2) {
    const id = tokens.slice(0, -1).join(' ')
    if (exists(id)) return { id, action }
  }
  return { id: tokens.join(' ') }
}

type SaveModuleParam = (moduleId: string, key: string, value: unknown) => void | Promise<void>

export function registerTuiCommand(
  ctx: Context,
  getEnabledModules: () => readonly string[],
  getModelsState: () => ModelDetection,
  getModelCatalog: () => Promise<Record<string, string[]>>,
  getModuleDirectory?: (moduleId: string) => string,
  saveModuleParam?: SaveModuleParam,
  refreshModule?: (id: string) => Promise<void>,
  knowledge?: () => SoulKnowledgeOwner | undefined,
): void {
  const sessionSubjects = new Map<string, string>()
  const upgradePreviews = new Map<string, { owner: SoulKnowledgeOwner; revision: string | null; preview: string }>()
  ctx.commands.register({
    name: 'prompt-tool',
    description: '查看状态，管理模块、规则和共享记忆',
    input: { hint: 'status | module [ID] | knowledge <JSON> | upgrade <JSON> | data-import <JSON> | on/off/toggle <模块参数> | [module <ID>] config <ID> [on/off/toggle]' },
    handler: async (invocation): Promise<CommandResult> => {
      const upgradeInput = /^upgrade\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
      if (upgradeInput) {
        try {
          const request = JSON.parse(upgradeInput[1]!) as Record<string, unknown>
          if (!request || Object.keys(request).some(key => !['moduleId', 'action', 'expectedRevision', 'expectedSourceDigest', 'expectedPreviewRevision'].includes(key))
            || typeof request.moduleId !== 'string' || !['preview', 'confirm'].includes(String(request.action))) throw new Error('须填 moduleId 和 action=preview|confirm')
          const directory = getModuleDirectory?.(request.moduleId)
          if (!directory || !refreshModule) throw new Error('升级模块或重建入口不可用')
          invocation.signal.throwIfAborted()
          const candidate = await readSoulUpgradePreview(directory)
          if (candidate.status !== 'ready' || !candidate.files.length) return { kind: 'error', text: JSON.stringify(candidate) }
          const choices = { targetId: request.moduleId, overwrite: true }
          const owner = knowledge?.(), previewKey = JSON.stringify([invocation.agent.id, request.moduleId])
          if (!owner) throw new Error('无法读取模块升级所需的记忆状态')
          if (request.action === 'preview') {
            const preview = moduleImportPreview(userModulesDir(), candidate.files, choices)
            if (!('prepared' in preview)) throw new Error('升级候选需要额外选择')
            const current = owner.status(directory)
            if (current.state === 'unavailable') throw new Error('模块升级前无法核实记忆授权：' + current.reason)
            upgradePreviews.set(previewKey, { owner, revision: current.binding?.revision ?? null, preview: preview.previewRevision })
            return { kind: 'success', text: JSON.stringify({ ...candidate, files: undefined, expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision, summary: preview.summary }) }
          }
          if (request.expectedRevision !== candidate.expectedRevision || typeof request.expectedSourceDigest !== 'string' || typeof request.expectedPreviewRevision !== 'string') throw new Error('升级预览已过期或缺少确认字段，请重新预览')
          const confirmed = upgradePreviews.get(previewKey)
          if (!confirmed || confirmed.owner !== owner || confirmed.preview !== request.expectedPreviewRevision) throw new Error('升级预览已失效，请重新预览')
          const installed = await owner.upgrade(directory, candidate.files, { ...choices, expectedSourceDigest: request.expectedSourceDigest, expectedPreviewRevision: request.expectedPreviewRevision }, confirmed.revision, invocation.signal)
          upgradePreviews.delete(previewKey)
          try { await refreshModule(request.moduleId) } catch (error) {
            return { kind: 'error', text: JSON.stringify({ ...installed, persisted: true, publicationPending: true, reason: String((error as Error).message) }) }
          }
          return { kind: 'success', text: JSON.stringify({ ...installed, persisted: true, publicationPending: false, knowledgeAuthorizationChanged: false }) }
        } catch (error) { return { kind: 'error', text: `升级模块拒绝：${String((error as Error).message)}` } }
      }
      const knowledgeInput = /^knowledge\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
      if (knowledgeInput) {
        try {
          const request = JSON.parse(knowledgeInput[1]!) as SoulKnowledgeRequest
          if (!request || typeof request.moduleId !== 'string' || typeof request.action !== 'string') throw new Error('请指定 moduleId 和 action')
          const directory = getModuleDirectory?.(request.moduleId), owner = knowledge?.()
          if (!directory || !owner) throw new Error('模块或共享记忆持久状态不可用')
          invocation.signal.throwIfAborted()
          const session = invocation.agent.session, sessionId = session.id
          const assertUser = () => {
            invocation.signal.throwIfAborted()
            if (session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0) throw new Error('仅允许用户在主会话中管理共享记忆')
            const sessions = ctx.get('sessions') as { get(id: string): Agent['session'] | undefined } | undefined
            if (sessions?.get(sessionId) !== session || invocation.agent.session !== session || session.id !== sessionId || knowledge?.() !== owner || getModuleDirectory?.(request.moduleId) !== directory) throw new Error('会话或模块已变化，请重新查询')
          }
          assertUser()
          if (request.action === 'status') {
            if (Object.keys(request).some(key => key !== 'moduleId' && key !== 'action')) throw new Error('status 只接受 moduleId 和 action')
            const { binding, ...summary } = owner.status(directory, sessionId)
            const assistedConsolidation = (ctx.get(SOUL_SELF_SERVICE) as { assistedStatus?: (id: string, agent: Agent) => Record<string, unknown> } | undefined)?.assistedStatus?.(request.moduleId, invocation.agent) ?? { state: 'unavailable', reason: 'Soul运行时未装配' }
            return { kind: 'success', text: JSON.stringify({ ...summary, binding: binding && { revision: binding.revision }, assistedConsolidation }) }
          }
          const result = await owner.manage(directory, request, sessionId, invocation.signal, assertUser)
          if (result.state !== 'persisted') assertUser()
          return { kind: 'success', text: JSON.stringify(result) }
        } catch (error) { return { kind: 'error', text: `共享记忆操作拒绝：${String((error as Error).message)}` } }
      }
      const dataImport = /^data-import\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
      if (dataImport) {
        try {
          const request = JSON.parse(dataImport[1]!) as ModuleDataImportRequest
          if (!request || typeof request.moduleId !== 'string') throw new Error('导入须指定 moduleId')
          const dir = getModuleDirectory?.(request.moduleId)
          if (!dir) throw new Error('未找到模块：' + request.moduleId)
          const owner = knowledge?.()
          if (knowledge && !owner) throw new Error('共享记忆持久状态不可用')
          invocation.signal.throwIfAborted()
          const result = await (owner ? owner.importData(dir, request, invocation.signal) : runModuleDataImport(dir, request))
          return { kind: 'success', text: JSON.stringify(result) }
        } catch (error) {
          return { kind: 'error', text: `数据导入失败：${failureReason(error)}` }
        }
      }
      const usage = (): CommandResult => ({
        kind: 'error',
        text: '用法 /prompt-tool <命令>\n' +
          '  status 查看状态\n' +
          '  module [ID] 查看或选择模块。参数和规则命令也可加 module <ID> 切换目标。\n' +
          `  on|off|toggle <${TUI_PARAM_SWITCHES.join('|')}>\n` +
          '  config <规则ID> [on|off|toggle]（ID 可含空格）\n' +
          '以下命令接 JSON，必填 moduleId\n' +
          '  主会话用 knowledge 的 action=status 查看共享记忆。enable、disable 用 status 的 revision 作为 expectedRevision。按模块启用一次，跨项目和会话共享。\n' +
          '  资料用 sources、source-preview、source-confirm、revoke，新授权用 scope=general。学习用 learning-list、learning-confirm、learning-withdraw、learning-forget。\n' +
          '  legacy-list 分页查看旧账（limit 1–30，下一页传 cursor=nextCursor）。legacy-preview 指定 entryId 和 scope=general，legacy-confirm 加上预览返回的 expectedRevision。legacy-revoke 指定原条目和范围，用列表的 revision 作为 expectedRevision。\n' +
          '  upgrade 用 action=preview 预览，confirm 时带回三项 expected 字段。保留授权。\n' +
          '  data-import 用 sourceDirectory + paths 或 initialize:true。预览后带 expectedRevision，只补缺失项。',
      })
      const raw = invocation.rawInput.trim().split(/\s+/).filter((token) => token.length > 0)
      const sessionKey = invocation.agent?.id ?? ''
      const declares = raw[0] === 'module'
      const inlineId = declares ? raw[1] : undefined
      if (declares && inlineId === undefined) {
        const current = sessionSubjects.get(sessionKey)
        return { kind: 'success', text: current === undefined
          ? '请用 /prompt-tool module <ID> 选择模块'
          : `目标模块：${current}` }
      }
      const tokens = declares ? raw.slice(2) : raw
      const declared = declares ? inlineId : sessionSubjects.get(sessionKey)
      const moduleDir = declared === undefined ? '' : (getModuleDirectory?.(declared) ?? '')
      const noTarget = (): CommandResult => ({ kind: 'error', text: declared === undefined
        ? '请先用 /prompt-tool module <ID> 选择模块，或在命令前加 module <ID>'
        : `未找到模块 ${declared}：模块目录不存在或不可用` })
      if (declares && (declared === undefined || moduleDir.length === 0)) return noTarget()
      const commitSubject = (): void => { if (declares && declared !== undefined) sessionSubjects.set(sessionKey, declared) }
      const persistModuleParam = async (key: string, value: unknown): Promise<CommandResult | undefined> => {
        if (declared === undefined || moduleDir.length === 0) return noTarget()
        if (saveModuleParam === undefined) {
          return { kind: 'error', text: `无法保存 ${key}：模块参数保存回调不可用` }
        }
        try {
          await saveModuleParam(declared, key, value)
          return undefined
        } catch (error) {
          return { kind: 'error', text: `保存 ${key} 失败：${failureReason(error)}` }
        }
      }
      let snapshot: ReturnType<typeof readModuleRules> | undefined
      try {
        if (moduleDir) snapshot = readModuleRules(moduleDir)
      } catch (error) {
        return { kind: 'error', text: `读取规则失败：${failureReason(error)}` }
      }
      const rules = snapshot?.rules ?? []
      if (tokens.length === 0 || tokens[0] === 'status') {
        commitSubject()
        const enabledModules = getEnabledModules()
        const params = readModuleParams(moduleDir)
        const detection = getModelsState()
        const catalog = await getModelCatalog()
        const providersLine = detection.available
          ? `模型服务商：${detection.providers.join('、') || '（无）'}`
          : `未检测到模型服务商。providers=[${detection.providers.join(', ') || '空'}] error=${detection.error ?? '无'}`
        const catalogEntries = Object.entries(catalog)
        const modelsLine = catalogEntries.length > 0
          ? `模型：${catalogEntries.map(([provider, models]) => `${provider} → ${models.join(', ')}`).join('，')}`
          : '无模型名称（未提供或查询失败）'
        const { state, continuity, entry } = (moduleDir ? knowledge?.()?.status(moduleDir, invocation.agent.session.id) : undefined)
          ?? { state: 'unavailable', entry: '/prompt-tool knowledge <JSON>' }
        return { kind: 'success', text: renderTuiStatus(enabledModules, detection.available, params, rules, declared) + '\n' + providersLine + '\n' + modelsLine + '\n共享记忆\n' + JSON.stringify({ state, continuity, entry }) }
      }
      if (tokens[0] === 'config') {
        const { id, action } = parseIdentifierAndAction(
          tokens.slice(1),
          (candidate) => rules.some(rule => rule.id === candidate),
        )
        if (id.length === 0) return usage()
        if (declared === undefined || moduleDir.length === 0) return noTarget()
        commitSubject()
        const current = rules.find(rule => rule.id === id)
        if (current === undefined) {
          return { kind: 'error', text: `未找到规则 ${id}，用 /prompt-tool module ${declared} status 查看 ID` }
        }
        if (action === undefined) return { kind: 'success', text: renderConfigDetail(id, rules) }
        const next = parseTuiBoolean(action, current.enabled !== false)
        if (next === undefined) return usage()
        if (!snapshot || !refreshModule) return { kind: 'error', text: '规则保存通道不可用' }
        try {
          editModuleRules(moduleDir, {
            expectedRevisions: snapshot.revisions,
            ...(next ? { activateRuleId: id } : { edits: [{ previousId: id, rule: { ...current, enabled: false }, settingsChanged: true }] }),
          })
        } catch (error) {
          if (error instanceof ModuleWriteError && error.persisted) return { kind: 'error', text: error.message }
          return { kind: 'error', text: `保存规则失败：${failureReason(error)}` }
        }
        try { await refreshModule(declared) } catch (error) {
          return { kind: 'error', text: `规则已保存，但重新装配失败：${failureReason(error)}` }
        }
        return { kind: 'success', text: `已把规则 ${id} 设为 ${next ? '开' : '关'}\n\n${renderConfigDetail(id, readModuleRules(moduleDir).rules)}` }
      }
      const action = tokens[0]
      const key = tokens[1] && (parameterName(tokens[1]) ?? tokens[1])
      if (action !== 'on' && action !== 'off' && action !== 'toggle') return usage()
      if (key === undefined || !TUI_PARAM_SWITCHES.includes(key)) return usage()
      if (declared === undefined || moduleDir.length === 0) return noTarget()
      commitSubject()
      const currentValue = readModuleParams(moduleDir)[key] ?? ENGINE_PARAM_DEFINITIONS[key as EngineParamKey]?.defaultValue
      if (typeof currentValue !== 'boolean') {
        return { kind: 'error', text: `${key} 不是布尔开关，不能这样切换` }
      }
      const next = parseTuiBoolean(action, currentValue)
      if (next === undefined) return usage()
      const failure = await persistModuleParam(key, next)
      if (failure !== undefined) return failure
      const params = readModuleParams(moduleDir)
      if (params[key] !== next) {
        const actual = typeof params[key] === 'boolean' ? `当前有效值仍为${params[key] ? '开' : '关'}，请检查能力声明和受众范围` : '未能确认当前有效值'
        return { kind: 'error', text: `${key} 已保存，但${actual}` }
      }
      return { kind: 'success', text: `已把 ${key} 设为 ${next ? '开' : '关'}

${renderTuiStatus(getEnabledModules(), getModelsState().available, params, readModuleRules(moduleDir).rules, declared)}` }
    },
  })
}
