import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { ModelDetection } from './models.ts'
import type { RuleDefinition } from '../shared/rules.ts'
import { readModuleRules, editModuleRules } from '../host/module-rules.ts'
import { failureReason, ModuleWriteError } from '../host/module-write.ts'
import { effectiveModuleParams, readModuleFacts, resolveModuleFacts, resolveModuleParams } from '../host/module-params.ts'
import { loadModuleMetadataSpec } from '../host/module-spec.ts'
import { ENGINE_PARAM_DEFINITIONS, parameterName, type EngineParamKey } from '../shared/capabilities/setting-definitions.ts'
import { runModuleDataImport, type ModuleDataImportRequest } from '../host/module-data-import.ts'
import type { MemoryKnowledgeOwner, MemoryKnowledgeRequest } from '../host/memory-knowledge.ts'
import { MEMORY_CONTEXT_SERVICE } from '../engine/service-names.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

const TUI_PARAM_SWITCHES = Object.entries(ENGINE_PARAM_DEFINITIONS)
  .filter(([, definition]) => definition.kind === 'boolean').map(([key]) => key)

function readModuleState(moduleDir: string): { params: Record<string, unknown>; hasData: boolean } {
  if (!moduleDir) return { params: {}, hasData: false }
  try {
    const spec = loadModuleMetadataSpec(moduleDir)
    const params = resolveModuleParams(spec)
    const facts = resolveModuleFacts(spec, params, moduleDir)
    return { params: effectiveModuleParams(params, facts), hasData: facts.effectiveModules?.includes('module-data') === true }
  } catch {
    return { params: {}, hasData: false }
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
  knowledge?: () => MemoryKnowledgeOwner | undefined,
): void {
  const sessionSubjects = new Map<string, string>()
  ctx.commands.register({
    name: 'prompt-tool',
    description: '查看状态，管理模块、规则和模块记忆',
    input: { hint: 'status | module [ID] | knowledge <JSON> | data-import <JSON> | on/off/toggle <模块参数> | [module <ID>] config <ID> [on/off/toggle]' },
    handler: async (invocation): Promise<CommandResult> => {
      const knowledgeInput = /^knowledge\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
      if (knowledgeInput) {
        try {
          const request = JSON.parse(knowledgeInput[1]!) as MemoryKnowledgeRequest
          if (!request || typeof request.moduleId !== 'string' || typeof request.action !== 'string') throw new Error('请指定 moduleId 和 action')
          const directory = getModuleDirectory?.(request.moduleId), owner = knowledge?.()
          if (!directory || !owner) throw new Error('模块目录或记忆服务不可用')
          const verify = () => {
            invocation.signal.throwIfAborted()
            if (knowledge?.() !== owner || getModuleDirectory?.(request.moduleId) !== directory) throw new Error('模块或记忆服务已变化，请重新查询')
            if (!readModuleFacts(directory).effectiveModules?.includes('module-data')) throw new Error('当前模块未启用模块数据读写')
          }
          if (request.action === 'status') {
            verify()
            if (Object.keys(request).some(key => key !== 'moduleId' && key !== 'action')) throw new Error('status 只接受 moduleId 和 action')
            const { binding: _binding, ...summary } = owner.status(directory)
            const assistedConsolidation = (ctx.get(MEMORY_CONTEXT_SERVICE) as { assistedStatus?: (id: string, agent: Agent) => Record<string, unknown> } | undefined)?.assistedStatus?.(request.moduleId, invocation.agent) ?? { state: 'unavailable', reason: '模块记忆运行时未装配' }
            return { kind: 'success', text: JSON.stringify({ ...summary, assistedConsolidation }) }
          }
          const sessionId = request.action === 'learning-confirm' ? invocation.agent.session.id : ''
          const result = await owner.manage(directory, request, sessionId, invocation.signal, verify)
          return { kind: 'success', text: JSON.stringify(result) }
        } catch (error) { return { kind: 'error', text: `模块记忆操作拒绝：${String((error as Error).message)}` } }
      }
      const dataImport = /^data-import\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
      if (dataImport) {
        try {
          const request = JSON.parse(dataImport[1]!) as ModuleDataImportRequest
          if (!request || typeof request.moduleId !== 'string') throw new Error('导入须指定 moduleId')
          const dir = getModuleDirectory?.(request.moduleId)
          if (!dir) throw new Error('未找到模块：' + request.moduleId)
          const owner = knowledge?.()
          if (knowledge && !owner) throw new Error('模块记忆持久状态不可用')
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
          '  knowledge 的 action=status 查状态，enable 恢复记录，disable 暂停记录但保留查询。后两者用最新 status 的 revision 作为 expectedRevision。\n' +
          '  knowledge 的 action=learning-list 查学习项，learning-confirm 确认，learning-withdraw 撤回。后两者须传 learningId 和 expectedRevision。\n' +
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
        const { params, hasData } = readModuleState(moduleDir)
        const detection = getModelsState()
        const catalog = await getModelCatalog()
        const providersLine = detection.available
          ? `模型服务商：${detection.providers.join('、') || '（无）'}`
          : `未检测到模型服务商。providers=[${detection.providers.join(', ') || '空'}] error=${detection.error ?? '无'}`
        const catalogEntries = Object.entries(catalog)
        const modelsLine = catalogEntries.length > 0
          ? `模型：${catalogEntries.map(([provider, models]) => `${provider} → ${models.join(', ')}`).join('，')}`
          : '无模型名称（未提供或查询失败）'
        const text = renderTuiStatus(enabledModules, detection.available, params, rules, declared) + '\n' + providersLine + '\n' + modelsLine
        if (!hasData) return { kind: 'success', text }
        const { state, continuity, entry } = knowledge?.()?.status(moduleDir)
          ?? { state: 'unavailable', entry: '/prompt-tool knowledge <JSON>' }
        return { kind: 'success', text: text + '\n模块记忆\n' + JSON.stringify({ state, continuity, entry }) }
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
      const currentValue = readModuleState(moduleDir).params[key] ?? ENGINE_PARAM_DEFINITIONS[key as EngineParamKey]?.defaultValue
      if (typeof currentValue !== 'boolean') {
        return { kind: 'error', text: `${key} 不是布尔开关，不能这样切换` }
      }
      const next = parseTuiBoolean(action, currentValue)
      if (next === undefined) return usage()
      const failure = await persistModuleParam(key, next)
      if (failure !== undefined) return failure
      const params = readModuleState(moduleDir).params
      if (params[key] !== next) {
        const actual = typeof params[key] === 'boolean' ? `当前有效值仍为${params[key] ? '开' : '关'}，请检查能力声明和受众范围` : '未能确认当前有效值'
        return { kind: 'error', text: `${key} 已保存，但${actual}` }
      }
      return { kind: 'success', text: `已把 ${key} 设为 ${next ? '开' : '关'}

${renderTuiStatus(getEnabledModules(), getModelsState().available, params, readModuleRules(moduleDir).rules, declared)}` }
    },
  })
}
