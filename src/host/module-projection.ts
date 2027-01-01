import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { RuleContent, RuleDefinition, RuleRevisions, RuleSettings } from '../shared/rules.ts'
import { isReservedRuleFileName, RULE_SETTING_KEYS } from '../shared/rules.ts'
import { nextConfigSequence } from '../shared/module-config-order.ts'
import { parseCapabilities } from '../shared/capabilities/catalog.ts'
import { parseResourceRefs } from '../shared/resource-refs.ts'
import { assertModuleId, assertNoModuleLinks } from './module-install.ts'
import { failureReason, ModuleWriteError, record, revisionOf } from './module-write.ts'
import { MODULE_DEFINITION_FILE } from './paths.ts'
import { assertRuleId, compileRulePlan } from '../engine/rule-spec.ts'
import { isModuleVariableName } from '../engine/interpolate.ts'
import { loadTemplate } from '../engine/schema.ts'
import { assertModuleAssetReference, resolveModuleReadPath } from './module-file-path.ts'

export function nextModuleConfigSequence(current: Record<string, number>, reserved: readonly number[] = []): number {
  try { return nextConfigSequence(current, reserved) } catch (error) { throw new ModuleWriteError(failureReason(error)) }
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  return record(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value
}
export const ruleValueRevision = (value: unknown): string => revisionOf(JSON.stringify(stable(value)))

export function normalizeVariableGroup(input: unknown, moduleId: string): string | undefined {
  if (input == null) return
  if (typeof input !== 'string') throw new ModuleWriteError('variableGroup 必须是以英文逗号分隔的模块 ID 名单')
  if (!input.trim()) return
  const ids = new Set(input.split(',').map(id => id.trim()))
  for (const id of ids) {
    try { assertModuleId(id) } catch { throw new ModuleWriteError('variableGroup 含无效模块 ID') }
  }
  if (ids.size < 2 || !ids.has(moduleId)) throw new ModuleWriteError('variableGroup 必须包含当前模块和至少一个配套模块')
  return [...ids].sort().join(',')
}

export function assertVariableValues(value: unknown): asserts value is Record<string, string> {
  if (!record(value)) throw new ModuleWriteError('variables 必须是平铺字符串对象')
  const entries = Object.entries(value)
  if (entries.length > 4096) throw new ModuleWriteError('variables 最多允许 4096 个键')
  let bytes = 0
  for (const [key, item] of entries) {
    if (typeof item !== 'string') throw new ModuleWriteError('variables 必须是平铺字符串对象')
    if (!isModuleVariableName(key)) throw new ModuleWriteError(`变量名非法或保留：${key}`)
    const size = Buffer.byteLength(item)
    if (size > 1024 * 1024) throw new ModuleWriteError(`变量值超过 1 MiB：${key}`)
    bytes += Buffer.byteLength(key) + size
  }
  if (bytes > 4 * 1024 * 1024) throw new ModuleWriteError('variables 总量超过 4 MiB')
}

export function assertRuleFileId(id: unknown): asserts id is string {
  try { assertRuleId(id) } catch (error) {
    if (error instanceof TypeError) throw new ModuleWriteError(error.message)
    throw error
  }
  if (isReservedRuleFileName(id)) throw new ModuleWriteError(`规则标识是保留文件名：${String(id)}`)
}

export function assertCanonicalRuleSource(source: unknown): asserts source is Record<string, unknown> {
  if (!record(source)) throw new ModuleWriteError('module.yml 必须是对象')
  if (source.capabilities !== undefined) {
    try { parseCapabilities(source.capabilities, source.modules) }
    catch (error) { throw new ModuleWriteError((error as Error).message, 400, 'engine-capability-invalid') }
  }
  if (Object.hasOwn(source, 'persona')) throw new ModuleWriteError('顶层 persona 已退役；请手工重建为 rules 中的 persona 动作', 400, 'persona-format-retired')
  if (source.rules !== undefined && !Array.isArray(source.rules)) throw new ModuleWriteError('module.yml.rules 必须是数组')
  if (typeof source.composition === 'string' && source.composition.startsWith('./') && !source.composition.includes('\n')) {
    assertModuleAssetReference(source.composition, 'composition')
  }
  const retired = ['character-tools', 'world-book-tools', 'session-var-tools']
  const names = [...(Array.isArray(source.modules) ? source.modules : []), ...Object.keys(record(source.moduleConfigs) ? source.moduleConfigs : {})]
  if (names.some(name => retired.includes(String(name)))) throw new ModuleWriteError('旧角色/世界书/会话变量能力已退役；请重新导入或显式转换为模块工具')
}

type PackageTemplateLoader = (file: unknown, path?: string) => unknown

export function rulePromptConfigOptions(directory: string, dependOn?: (file: string) => void, fromPackage?: PackageTemplateLoader) {
  const templateBaseUrl = pathToFileURL(join(directory, MODULE_DEFINITION_FILE))
  const templateModuleRoot = pathToFileURL(directory.replace(/[\\/]?$/, '/'))
  return { templateBaseUrl, templateModuleRoot, loadTemplate: (file: unknown): unknown => {
    if (typeof file !== 'string' || file.length === 0) return fromPackage?.(file)
    const target = fileURLToPath(new URL(file, templateBaseUrl))
    const path = relative(directory, target).split(sep).join('/')
    assertModuleAssetReference(path, 'templateFile')
    if (fromPackage) return fromPackage(file, path)
    if (path.startsWith('assets/')) {
      const resolved = resolveModuleReadPath(directory, path, ['assets'], {}, dependOn)
      return loadTemplate(pathToFileURL(resolved).href, templateBaseUrl, pathToFileURL(dirname(resolved) + '/'))
    }
    assertNoModuleLinks(target)
    if (path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path))) dependOn?.(target)
    return loadTemplate(file, templateBaseUrl, templateModuleRoot)
  } }
}

export function withoutRuleSettings<T extends Partial<RuleDefinition>>(source: T): Omit<T, typeof RULE_SETTING_KEYS[number]> {
  const content = { ...source }
  for (const key of RULE_SETTING_KEYS) delete content[key]
  return content
}

export function ruleWithSettings(source: RuleDefinition, state: Omit<RuleSettings, 'order'>): RuleDefinition {
  const rule: RuleDefinition = withoutRuleSettings(source)
  for (const key of RULE_SETTING_KEYS) if (Object.hasOwn(state, key)) Object.assign(rule, { [key]: state[key] })
  return rule
}

export interface Projection {
  contents: RuleContent[]
  settings: Record<string, RuleSettings>
  variables: Record<string, string>
  variablesEnabled: boolean
  variableGroup?: string
}
export interface ModuleDefinitionValidationOptions {
  loadTemplate?: PackageTemplateLoader
}

export function projection(source: Record<string, unknown>, directory: string, validation: ModuleDefinitionValidationOptions = {}, dependOn?: (file: string) => void, validateRules = true): Projection {
  const rules = (source.rules ?? []) as RuleDefinition[]
  const seen = new Set<string>()
  for (const rule of rules) {
    if (!record(rule)) throw new ModuleWriteError('规则必须是对象')
    assertRuleFileId(rule.id)
    const key = rule.id.toLowerCase()
    if (seen.has(key)) throw new ModuleWriteError(`规则文件名重复或大小写冲突：${rule.id}`)
    seen.add(key)
  }
  if (source.configOrder !== undefined && !record(source.configOrder)) throw new ModuleWriteError('configOrder 必须是对象')
  const order = (source.configOrder ?? {}) as Record<string, number>
  for (const [id, sequence] of Object.entries(order)) {
    assertRuleFileId(id)
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new ModuleWriteError(`规则 ${id} 的顺序必须是非负安全整数`)
  }
  if (source.variables !== undefined) assertVariableValues(source.variables)
  if (source.resourceRefs !== undefined) validateResourceRefs(source, basename(directory))
  if (source.variablesEnabled !== undefined && typeof source.variablesEnabled !== 'boolean') throw new ModuleWriteError('variablesEnabled 必须是布尔值')
  if (source.stWorldBookRecursive !== undefined) throw new ModuleWriteError('stWorldBookRecursive 已退役；请重新导入或显式转换为 contextActivationRecursive')
  if (source.contextActivationRecursive !== undefined && typeof source.contextActivationRecursive !== 'boolean') throw new ModuleWriteError('contextActivationRecursive 必须是布尔值')
  const variables = structuredClone((source.variables ?? {}) as Record<string, string>)
  const variablesEnabled = source.variablesEnabled !== false
  const variableGroup = normalizeVariableGroup(source.variableGroup, basename(directory))
  if (validateRules) try {
    compileRulePlan(rules, { moduleId: basename(directory), configOrder: order, variables, variablesEnabled,
      promptConfigOptions: rulePromptConfigOptions(directory, dependOn, validation.loadTemplate) })
  } catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error)) }
  const contents: RuleContent[] = []
  const settings: Record<string, RuleSettings> = Object.create(null)
  let tail: number | undefined
  for (const rule of rules) {
    const content = withoutRuleSettings(rule)
    contents.push(content)
    let sequence = Object.hasOwn(order, rule.id) ? order[rule.id] : undefined
    if (sequence === undefined) {
      tail ??= nextModuleConfigSequence(order)
      sequence = tail
      tail += 10
    }
    if (!Number.isSafeInteger(sequence)) throw new ModuleWriteError('规则顺序超出安全整数范围')
    const state: RuleSettings = { order: sequence }
    for (const key of RULE_SETTING_KEYS) if (rule[key] !== undefined) Object.assign(state, { [key]: rule[key] })
    settings[rule.id] = state
  }
  return { contents, settings, variables, variablesEnabled, variableGroup }
}

export function validateResourceRefs(source: Record<string, unknown>, id: string) {
  const names = new Set(Object.keys(source.variables ?? {}))
  try {
    const refs = parseResourceRefs(source.resourceRefs)
    for (const ref of refs) {
      if (ref.moduleId === id) throw new TypeError('模块不能引用自身，请直接使用本模块的资源')
      if (ref.kind !== 'variable') continue
      const name = ref.as ?? ref.key
      if (!isModuleVariableName(name) || !isModuleVariableName(ref.key)) throw new TypeError('变量引用名称无效')
      if (ref.enabled === false) continue
      if (names.has(name)) throw new TypeError(`变量 ${name} 重名，请设置引用别名`)
      names.add(name)
    }
    return refs
  } catch (error) { throw new ModuleWriteError(failureReason(error)) }
}

export function projectionRevisions({ contents, settings, variables, variablesEnabled, variableGroup }: Projection): RuleRevisions {
  return {
    rules: Object.fromEntries(contents.map(content => [content.id, ruleValueRevision(content)])),
    settings: ruleValueRevision({ rules: settings, variablesEnabled, variableGroup }),
    variables: ruleValueRevision(variables),
  }
}
