import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { ModelDetection } from './models.ts'
import type { RuleDefinition } from '../shared/rules.ts'
import { readModuleRules, editModuleRules } from '../host/module-rules.ts'
import { ModuleWriteError } from '../host/module-write.ts'
import { effectiveModuleParams, resolveModuleFacts, resolveModuleParams } from '../host/module-params.ts'
import { loadModuleMetadataSpec } from '../host/module-spec.ts'
import { ENGINE_PARAM_DEFINITIONS, parameterName, type EngineParamKey } from '../shared/capabilities/setting-definitions.ts'
import { modulesEnabledOps } from '../shared/module-settings.ts'
import { previewModuleDataImport, applyModuleDataImport, type ModuleDataImportRequest } from '../host/module-data-import.ts'
import type { SoulKnowledgeOwner, SoulKnowledgeRequest } from '../host/soul-knowledge.ts'
import { SOUL_SELF_SERVICE } from '../../engine/service-names.mjs'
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
    const params = resolveModuleParams(spec, {})
    return effectiveModuleParams(params, resolveModuleFacts(spec, params, moduleDir))
  } catch {
    return {}
  }
}

type TuiSource = { modulesEnabled: boolean; enabledModules?: readonly string[] }

function renderTuiStatus(source: TuiSource, modelsAvailable: boolean, params: Record<string, unknown>, rules: RuleDefinition[], moduleId: string | undefined): string {
  const onOff = (value: boolean): string => value ? '开' : '关'
  const paramBoolean = (key: string): boolean => (params[key] ?? ENGINE_PARAM_DEFINITIONS[key as EngineParamKey]?.defaultValue) === true
  const lines = [
    '提示词工具开关',
    `module                  ${moduleId ?? '（未声明模块目标：用 module <模块id> 声明）'}`,
    `enabledModules          ${source.enabledModules?.length ? source.enabledModules.join('、') : '（无）'}`,
    `${'modulesEnabled'.padEnd(22)}${onOff(source.modulesEnabled)}  模块运行总开关`,
    ...TUI_PARAM_SWITCHES.map(key => {
      return `${key.padEnd(22)}${onOff(paramBoolean(key))}  ${key}（模块）`
    }),
    `  modelsAvailable         ${modelsAvailable ? '是' : '否（未检测到模型服务商）'}`,
    '行为规则（条件 → 动作）:',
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

export type SaveModuleParam = (moduleId: string, key: string, value: unknown) => void | Promise<void>

export function registerTuiCommand(
  ctx: Context,
  ns: string,
  getSource: () => TuiSource,
  getModelsState: () => ModelDetection,
  getModelCatalog: () => Promise<Record<string, string[]>>,
  getModuleDirectory?: (moduleId: string) => string,
  saveModuleParam?: SaveModuleParam,
  refreshModule?: (id: string) => Promise<void>,
  knowledge?: () => SoulKnowledgeOwner | undefined,
): void {
  ctx.inject(['settings'], (sctx: Context) => {
    const sessionSubjects = new Map<string, string>()
    const upgradePreviews = new Map<string, { owner: SoulKnowledgeOwner; revision: string | null; preview: string }>()
    return sctx.commands.register({
      name: 'prompt-tool',
      description: '提示词工具：查看或切换本插件开关',
      input: { hint: 'status | module [模块id] | knowledge <JSON> | upgrade <JSON> | data-import <JSON> | on/off/toggle <开关> | [module <模块id>] config <id> [on/off/toggle]' },
      handler: async (invocation): Promise<CommandResult> => {
        const upgradeInput = /^upgrade\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
        if (upgradeInput) {
          try {
            const request = JSON.parse(upgradeInput[1]!) as Record<string, unknown>
            if (!request || Object.keys(request).some(key => !['moduleId', 'action', 'expectedRevision', 'expectedSourceDigest', 'expectedPreviewRevision'].includes(key))
              || typeof request.moduleId !== 'string' || !['preview', 'confirm'].includes(String(request.action))) throw new Error('升级必须显式声明模块moduleId和action=preview|confirm')
            const directory = getModuleDirectory?.(request.moduleId)
            if (!directory || !refreshModule) throw new Error('升级模块或重建入口不可用')
            invocation.signal.throwIfAborted()
            const candidate = await readSoulUpgradePreview(directory)
            if (candidate.status !== 'ready' || !candidate.files.length) return { kind: 'error', text: JSON.stringify(candidate) }
            const choices = { targetId: request.moduleId, overwrite: true }
            const owner = knowledge?.(), previewKey = JSON.stringify([invocation.agent.id, request.moduleId])
            if (!owner) throw new Error('升级知识库持久状态不可用')
            if (request.action === 'preview') {
              const preview = moduleImportPreview(userModulesDir(), candidate.files, choices)
              if (!('prepared' in preview)) throw new Error('升级候选需要额外选择')
              const current = owner.status(directory)
              if (current.state === 'unavailable') throw new Error('升级知识库授权不可用：' + current.reason)
              upgradePreviews.set(previewKey, { owner, revision: current.binding?.revision ?? null, preview: preview.previewRevision })
              return { kind: 'success', text: JSON.stringify({ ...candidate, files: undefined, expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision, summary: preview.summary }) }
            }
            if (request.expectedRevision !== candidate.expectedRevision || typeof request.expectedSourceDigest !== 'string' || typeof request.expectedPreviewRevision !== 'string') throw new Error('升级预览已过期或缺少确认凭据，请重新预览')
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
            if (!request || typeof request.moduleId !== 'string') throw new Error('知识库操作必须显式声明moduleId')
            const directory = getModuleDirectory?.(request.moduleId), owner = knowledge?.()
            if (!directory || !owner) throw new Error('模块或知识库持久状态不可用')
            invocation.signal.throwIfAborted()
            const result = request.action === 'preview' ? await owner.preview(directory, request, invocation.signal)
              : request.action === 'confirm' ? await owner.confirm(directory, request, invocation.signal)
                : request.action === 'status' ? { ...owner.status(directory), assistedConsolidation: (sctx.get(SOUL_SELF_SERVICE) as { assistedStatus?: (id: string, agent: Agent) => Record<string, unknown> } | undefined)?.assistedStatus?.(request.moduleId, invocation.agent) ?? { state: 'unavailable', reason: 'Soul运行时未装配' } } : await owner.manage(directory, request, invocation.agent.session.id, invocation.signal)
            if (!result) throw new Error('知识库action无效')
            return { kind: 'success', text: JSON.stringify(result) }
          } catch (error) { return { kind: 'error', text: `知识库操作拒绝：${String((error as Error).message)}` } }
        }
        const dataImport = /^data-import\s+([\s\S]+)$/.exec(invocation.rawInput.trim())
        if (dataImport) {
          try {
            const request = JSON.parse(dataImport[1]!) as ModuleDataImportRequest
            if (!request || typeof request.moduleId !== 'string') throw new Error('数据导入必须显式声明 moduleId')
            const dir = getModuleDirectory?.(request.moduleId)
            if (!dir) throw new Error('未找到模块：' + request.moduleId)
            const result = request.expectedRevision === undefined ? previewModuleDataImport(dir, request) : applyModuleDataImport(dir, request)
            return { kind: 'success', text: JSON.stringify(result) }
          } catch (error) {
            return { kind: 'error', text: `数据导入失败：${error instanceof Error ? error.message : String(error)}` }
          }
        }
        const usage = (): CommandResult => ({
          kind: 'error',
          text: '用法：/prompt-tool status\n' +
            `      /prompt-tool on|off|toggle <${['modulesEnabled', ...TUI_PARAM_SWITCHES].join('|')}>\n` +
            '      /prompt-tool module <模块id>（声明本次会话主语，随后命令都作用在它上面）\n' +
            '      /prompt-tool module（显示当前声明）\n' +
            '      /prompt-tool knowledge <JSON>（显式moduleId；action=preview|confirm|status；确认须带预览expectedRevision）\n' +
            '      /prompt-tool upgrade <JSON>（moduleId、action=preview|confirm；确认原样带回三份expected凭据，不改变知识库授权）\n' +
            '      /prompt-tool data-import <JSON>（moduleId + sourceDirectory/paths 或 initialize:true；预览后带 expectedRevision 应用，只补缺失）\n' +
            '      /prompt-tool module <模块id> on|off|toggle <模块参数>（单条命令前声明并执行）\n' +
            '      /prompt-tool config <id>（id 可含空格）\n' +
            '      /prompt-tool config <id> on|off|toggle\n' +
            '模块参数与规则读写要先声明主语（`module <模块id>`，可写在单条命令前覆盖）；没有声明就没有目标。',
        })
        const raw = invocation.rawInput.trim().split(/\s+/).filter((token) => token.length > 0)
        const sessionKey = invocation.agent?.id ?? ''
        const declares = raw[0] === 'module'
        const inlineId = declares ? raw[1] : undefined
        if (declares && inlineId === undefined) {
          const current = sessionSubjects.get(sessionKey)
          return { kind: 'success', text: current === undefined
            ? '未声明模块目标：用 /prompt-tool module <模块id> 声明本次会话的主语'
            : `本次会话主语：${current}` }
        }
        const tokens = declares ? raw.slice(2) : raw
        const declared = declares ? inlineId : sessionSubjects.get(sessionKey)
        const moduleDir = declared === undefined ? '' : (getModuleDirectory?.(declared) ?? '')
        const noTarget = (): CommandResult => ({ kind: 'error', text: declared === undefined
          ? '没有声明模块目标：用 /prompt-tool module <模块id> 声明本次会话主语，或写成 /prompt-tool module <模块id> …'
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
            return { kind: 'error', text: `保存 ${key} 失败：${error instanceof Error ? error.message : String(error)}` }
          }
        }
        let snapshot: ReturnType<typeof readModuleRules> | undefined
        try {
          if (moduleDir) snapshot = readModuleRules(moduleDir)
        } catch (error) {
          return { kind: 'error', text: `读取规则失败：${error instanceof Error ? error.message : String(error)}` }
        }
        const rules = snapshot?.rules ?? []
        if (tokens.length === 0 || tokens[0] === 'status') {
          commitSubject()
          const source = getSource()
          const params = readModuleParams(moduleDir)
          const detection = getModelsState()
          const catalog = await getModelCatalog()
          const providersLine = detection.available
            ? `检测到的模型服务商: ${detection.providers.join(', ') || '（无）'}`
            : `未检测到模型服务商。providers=[${detection.providers.join(', ') || '空'}] error=${detection.error ?? '无'}`
          const catalogEntries = Object.entries(catalog)
          const modelsLine = catalogEntries.length > 0
            ? `检测到的模型名: ${catalogEntries.map(([provider, models]) => `${provider} → ${models.join(', ')}`).join('；')}`
            : '未检测到模型名（adapter 未公布或查询失败）'
          const knowledgeStatus = moduleDir ? knowledge?.()?.status(moduleDir) : undefined
          return { kind: 'success', text: renderTuiStatus(source, detection.available, params, rules, declared) + '\n' + providersLine + '\n' + modelsLine + '\n知识库：' + JSON.stringify(knowledgeStatus ?? { state: 'unavailable', entry: '/prompt-tool knowledge <JSON：moduleId、action=preview|confirm|status>' }) }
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
            return { kind: 'error', text: `未找到规则 ${id}；用 /prompt-tool module ${declared} status 查看全部 id。` }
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
            return { kind: 'error', text: `保存规则失败：${error instanceof Error ? error.message : String(error)}` }
          }
          try { await refreshModule(declared) } catch (error) {
            return { kind: 'error', text: `规则已保存，但重新装配失败：${error instanceof Error ? error.message : String(error)}` }
          }
          return { kind: 'success', text: `已把规则 ${id} 设为 ${next ? '开' : '关'}\n\n${renderConfigDetail(id, readModuleRules(moduleDir).rules)}` }
        }
        const action = tokens[0]
        const key = tokens[1] && (parameterName(tokens[1]) ?? tokens[1])
        if (action !== 'on' && action !== 'off' && action !== 'toggle') return usage()
        const globalSwitch = key === 'modulesEnabled'
        if (key === undefined || (!globalSwitch && !TUI_PARAM_SWITCHES.includes(key))) return usage()
        if (!globalSwitch && (declared === undefined || moduleDir.length === 0)) return noTarget()
        commitSubject()
        const currentValue = globalSwitch ? getSource().modulesEnabled : readModuleParams(moduleDir)[key] ?? ENGINE_PARAM_DEFINITIONS[key as EngineParamKey]?.defaultValue
        if (typeof currentValue !== 'boolean') {
          return { kind: 'error', text: `${key} 不是布尔开关，不能这样切换` }
        }
        const next = parseTuiBoolean(action, currentValue)
        if (next === undefined) return usage()
        if (globalSwitch) {
          await sctx.settings.mutate(ns, modulesEnabledOps(next))
        } else {
          const failure = await persistModuleParam(key, next)
          if (failure !== undefined) return failure
        }
        const params = readModuleParams(moduleDir)
        if (!globalSwitch && params[key] !== next) {
          const actual = typeof params[key] === 'boolean' ? `当前有效值仍为${params[key] ? '开' : '关'}，请检查能力声明和受众范围` : '未能确认当前有效值'
          return { kind: 'error', text: `${key} 已保存，但${actual}` }
        }
        return { kind: 'success', text: `已把 ${key} 设为 ${next ? '开' : '关'}

${renderTuiStatus(getSource(), getModelsState().available, params, moduleDir ? readModuleRules(moduleDir).rules : [], declared)}` }
      },
    })
  })
}
