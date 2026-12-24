import { lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packageModulesDir } from './module-dirs.ts'
import { isDeepStrictEqual } from 'node:util'
import { Document, isAlias, isMap, isNode, isScalar, isSeq, parseDocument, visit } from 'yaml'
import type { Alias, Scalar, YAMLMap } from 'yaml'
import type { RuleContent, RuleDefinition, RuleRevisions, RuleSettings } from '../shared/rules.ts'
import { isReservedRuleFileName, RULE_SETTING_KEYS } from '../shared/rules.ts'
import { nextConfigSequence } from '../shared/module-config-order.ts'
import { parseCapabilities } from '../shared/capabilities/catalog.ts'

export function nextModuleConfigSequence(current: Record<string, number>, reserved: readonly number[] = []): number {
  try { return nextConfigSequence(current, reserved) } catch (error) { throw new ModuleWriteError(failureReason(error)) }
}
import { assertModuleId, assertModuleDefinitionSource, assertNoModuleLinks, createModuleStage, moduleDirectoryIdentity, modulePathExists } from './module-install.ts'
import { recoverMissingRules, swapModuleRules } from './module-install-transaction.ts'
import { failureReason, rulesConflict,
  assertPlain, assertUnownedUnchanged, canonicalDirectory, initializeNamedModuleFiles, ModuleWriteError, namedRuleFileStamp,
  namedRulesDirectory, readNamedRuleBytes, record, removeNamedRuleFile, revisionOf, serializeWithoutSharedAlias, withModuleLock, writeNamedRuleFile,
} from './module-write.ts'
import { MODULE_DEFINITION_FILE, RULES_DIR, RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import { assertRuleId, compileRules } from '../engine/rule-spec.ts'
import { isReservedInterpolationName } from '../engine/interpolate.ts'
import { loadTemplate } from '../engine/schema.ts'
import { assertModuleAssetReference, resolveModuleReadPath } from './module-file-path.ts'

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  return record(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value
}
export const ruleValueRevision = (value: unknown): string => revisionOf(JSON.stringify(stable(value)))
const digest = ruleValueRevision
const yaml = (value: unknown): string => new Document(value).toString()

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
    if (key.length === 0 || key !== key.trim() || Buffer.byteLength(key) > 256
      || ['__proto__', 'constructor', 'prototype'].includes(key) || isReservedInterpolationName(key)) throw new ModuleWriteError(`变量名非法或保留：${key}`)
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

export interface ModuleDefinitionSnapshot {
  dir: string
  file: string
  text: string
  doc: ReturnType<typeof parseDocument>
  source: Record<string, unknown>
  revision: string
  revisions: RuleRevisions
  rules: RuleDefinition[]
  configOrder: Record<string, number>
  variables: Record<string, string>
  variablesEnabled: boolean
  variableGroup?: string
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

interface Projection {
  contents: RuleContent[]
  settings: Record<string, RuleSettings>
  variables: Record<string, string>
  variablesEnabled: boolean
  variableGroup?: string
  revisions: RuleRevisions
}
interface ModuleDefinitionValidationOptions {
  loadTemplate?: PackageTemplateLoader
}

function projection(source: Record<string, unknown>, directory: string, validation: ModuleDefinitionValidationOptions = {}, dependOn?: (file: string) => void, validateRules = true, revisions?: RuleRevisions): Projection {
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
  if (source.variablesEnabled !== undefined && typeof source.variablesEnabled !== 'boolean') throw new ModuleWriteError('variablesEnabled 必须是布尔值')
  if (source.stWorldBookRecursive !== undefined) throw new ModuleWriteError('stWorldBookRecursive 已退役；请重新导入或显式转换为 contextActivationRecursive')
  if (source.contextActivationRecursive !== undefined && typeof source.contextActivationRecursive !== 'boolean') throw new ModuleWriteError('contextActivationRecursive 必须是布尔值')
  const variables = structuredClone((source.variables ?? {}) as Record<string, string>)
  const variablesEnabled = source.variablesEnabled !== false
  const variableGroup = normalizeVariableGroup(source.variableGroup, basename(directory))
  if (validateRules) try {
    compileRules(rules, { moduleId: basename(directory), configOrder: order, variables, variablesEnabled,
      promptConfigOptions: rulePromptConfigOptions(directory, dependOn, validation.loadTemplate) })
  } catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error)) }
  const contents: RuleContent[] = []
  const settings: Record<string, RuleSettings> = Object.create(null)
  const ruleRevisions: Record<string, string> = Object.create(null)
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
    if (revisions === undefined) ruleRevisions[rule.id] = digest(content)
  }
  const state = { rules: settings, variablesEnabled, variableGroup }
  return { contents, settings, variables, variablesEnabled, variableGroup,
    revisions: revisions ?? { rules: ruleRevisions, settings: digest(state), variables: digest(variables) } }
}

function templateDependencyRevision(file: string): string | undefined {
  assertNoModuleLinks(file)
  try { return revisionOf(readFileSync(file)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const projections = new WeakMap<ModuleDefinitionSnapshot, { projected: Projection; dependencies: Map<string, string | undefined> }>()
function recordDependency(dependencies: Map<string, string | undefined>, file: string, revision: string | undefined): void {
  if (dependencies.has(file) && dependencies.get(file) !== revision) throw sourceConflict()
  dependencies.set(file, revision)
}

function projectedSnapshot(snapshot: ModuleDefinitionSnapshot): Projection {
  const cached = projections.get(snapshot)!
  for (const [file, revision] of cached.dependencies) {
    if (templateDependencyRevision(file) !== revision) throw sourceConflict()
  }
  return cached.projected
}

function parseDefinition(text: string) {
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length > 0) throw new ModuleWriteError(`模块 YAML 无法解析：${doc.errors[0]!.message}`)
  return doc
}

function snapshotFromText(dir: string, text: string, validation: ModuleDefinitionValidationOptions = {}): ModuleDefinitionSnapshot {
  return validateModuleDefinitionDocument(dir, parseDefinition(text), text, validation)
}

function snapshotFromDocument(dir: string, raw: string | undefined, getDocument: () => ReturnType<typeof parseDocument>, source: unknown, validation: ModuleDefinitionValidationOptions = {},
  named?: { revision: string; revisions: RuleRevisions }, validateRules = true): ModuleDefinitionSnapshot {
  assertCanonicalRuleSource(source)
  if (source.id !== undefined && source.id !== basename(dir)) throw new ModuleWriteError('模块定义身份不匹配')
  readModuleLayerSettings(source)
  const revision = named?.revision ?? revisionOf(raw!)
  const dependencies = new Map<string, string | undefined>()
  const projected = projection(source, dir, validation, file => {
    recordDependency(dependencies, file, templateDependencyRevision(file))
  }, validateRules, named?.revisions)
  const configOrder = Object.fromEntries(Object.entries(projected.settings).map(([id, settings]) => [id, settings.order]))
  const rules = projected.contents.map(content => ruleWithSettings(content, projected.settings[content.id]!))
    .sort((left, right) => configOrder[left.id]! - configOrder[right.id]!)
  let document: ReturnType<typeof parseDocument> | undefined
  let text = raw
  const snapshot = { dir, file: named === undefined ? join(dir, MODULE_DEFINITION_FILE) : join(dir, RULES_DIR, RULES_SETTINGS_FILE),
    get doc() {
      if (document === undefined) {
        document = getDocument()
        if (raw === undefined) {
          reconcileYaml(document, document.contents, document.toJS(), source)
          text = document.toString()
        }
      }
      return document
    },
    get text() { return text ??= this.doc.toString() },
    source, revision, revisions: projected.revisions, rules, configOrder, variables: projected.variables, variablesEnabled: projected.variablesEnabled, variableGroup: projected.variableGroup }
  projections.set(snapshot, { projected, dependencies })
  projectedSnapshot(snapshot)
  return snapshot
}

export function validateModuleDefinitionDocument(directory: string, doc: ModuleDefinitionSnapshot['doc'], text = doc.toString(), options: ModuleDefinitionValidationOptions = {}): ModuleDefinitionSnapshot {
  return snapshotFromDocument(directory, text, () => doc, doc.toJS(), options)
}

function expandRuleAliases(doc: ModuleDefinitionSnapshot['doc'], value: unknown): void {
  const anchors = new Map<string, unknown>()
  const walk = (node: unknown, expected: unknown): unknown => {
    if (isAlias(node)) {
      if (anchors.has(node.source) && isDeepStrictEqual(anchors.get(node.source), expected)) return node
      const replacement = doc.createNode(expected)
      replacement.comment = node.comment
      replacement.commentBefore = node.commentBefore
      return replacement
    }
    if (isNode(node) && node.anchor) anchors.set(node.anchor, expected)
    if (isMap(node) && record(expected)) {
      for (const pair of node.items) pair.value = walk(pair.value, expected[String(pair.key)])
    } else if (isSeq(node) && Array.isArray(expected)) {
      node.items = node.items.map((item, i) => walk(item, expected[i]))
    }
    return node
  }
  doc.contents = walk(doc.contents, value) as typeof doc.contents
}

function moduleMetadata(source: Record<string, unknown>, settings: ReadonlyMap<string, RuleSettings>): Record<string, unknown> {
  const { rules, variables, variablesEnabled: _enabled, configOrder, ...metadata } = source
  if (rules !== undefined) metadata.rules = []
  if (variables !== undefined) metadata.variables = {}
  if (record(configOrder)) metadata.configOrder = Object.fromEntries(Object.entries(configOrder).filter(([id]) => !settings.has(id)))
  return metadata
}

function preserveSettingsAliasOrder(settings: ModuleDefinitionSnapshot['doc']): void {
  const firstUses = new Map<string, Alias>()
  const replacements = new Map<Scalar | Alias, Scalar | Alias>()
  visit(settings, {
    Alias(key, node) {
      if (key !== 'key' && !firstUses.has(node.source)) firstUses.set(node.source, node)
    },
    Scalar(key, node) {
      if (key === 'key' || !node.anchor) return
      const alias = firstUses.get(node.anchor)
      if (!alias) return
      const target = node.clone() as Scalar
      target.comment = alias.comment
      target.commentBefore = alias.commentBefore
      const reference = alias.clone() as Alias
      reference.comment = node.comment
      reference.commentBefore = node.commentBefore
      replacements.set(alias, target)
      replacements.set(node, reference)
    },
  })
  visit(settings, { Node: (_key, node) => isScalar(node) || isAlias(node) ? replacements.get(node) : undefined })
}

function namedModuleFiles(snapshot: ModuleDefinitionSnapshot): Record<string, string> {
  const { contents, settings, variables, variablesEnabled } = projectedSnapshot(snapshot)
  const source = snapshot.doc.clone()
  renameConflictingAnchors(source, new Map())
  const rules = source.get('rules', true)
  const originals = new Map(isSeq(rules) ? rules.items.flatMap(rule => isMap(rule) ? [[rule.get('id'), rule] as const] : []) : [])
  const values = new Map((snapshot.source.rules as RuleDefinition[] | undefined)?.map(rule => [rule.id, rule]))
  const ordered = new Map(contents.map(body => [body.id, settings[body.id]!]))
  const metadata = source.clone()
  const metadataValues = moduleMetadata(snapshot.source, ordered)
  reconcileYaml(metadata, metadata.contents, snapshot.source, metadataValues)
  const template = source.clone()
  template.comment = template.commentBefore = template.contents = null
  const state = template.clone()
  state.comment = source.comment
  state.commentBefore = source.commentBefore
  const entries = state.createNode({}) as YAMLMap
  const sourceOrder = source.get('configOrder', true)
  const orderNodes = new Map(isMap(sourceOrder) ? sourceOrder.items.map(pair => [String(pair.key), pair]) : [])
  for (const [id, value] of ordered) {
    const node = state.createNode(value) as YAMLMap
    const original = originals.get(id)
    if (original) node.items = node.items.map(pair => {
      const key = String(pair.key)
      if (key !== 'order') return original.items.find(field => String(field.key) === key)?.clone() ?? pair
      const order = orderNodes.get(id)
      if (order && isNode(order.value)) {
        pair.value = order.value.clone()
        if (isNode(pair.key) && isNode(order.key)) mergeRuleComments(pair.key, order.key)
      }
      return pair
    })
    entries.items.push(state.createPair(id, node))
  }
  const stateMap = state.createNode({}) as YAMLMap
  state.contents = stateMap as typeof state.contents
  state.set('rules', entries)
  const variableSwitch = (source.contents as YAMLMap).items.find(pair => String(pair.key) === 'variablesEnabled')
  if (variableSwitch) stateMap.items.push(variableSwitch.clone())
  state.set('module', metadata.contents)
  preserveSettingsAliasOrder(state)
  expandRuleAliases(state, { rules: Object.fromEntries(ordered), module: metadataValues, variablesEnabled })
  const variablesFile = template.clone()
  const variableNode = source.get('variables', true)
  variablesFile.contents = isNode(variableNode) ? variableNode.clone() as typeof variablesFile.contents
    : variablesFile.createNode(variables) as typeof variablesFile.contents
  const variablesKey = (source.contents as YAMLMap).items.find(pair => String(pair.key) === 'variables')?.key
  if (isNode(variablesKey)) mergeRuleComments(variablesFile, variablesKey)
  expandRuleAliases(variablesFile, variables)
  return Object.fromEntries([
    ...contents.map(content => {
      const original = originals.get(content.id)
      if (!original) return [content.id + '.yml', yaml(content)]
      const doc = template.clone()
      doc.contents = original.clone() as typeof doc.contents
      reconcileYaml(doc, doc.contents, values.get(content.id), content)
      expandRuleAliases(doc, content)
      return [content.id + '.yml', doc.toString()]
    }),
    [RULES_SETTINGS_FILE, state.toString()],
    [RULES_VARIABLES_FILE, variablesFile.toString()],
  ])
}

export function restoreModuleRules(directory: string): void {
  if (modulePathExists(join(directory, RULES_DIR))) return
  const dir = canonicalDirectory(directory)
  if (dirname(dir) === canonicalDirectory(packageModulesDir())) return
  const rules = join(dir, RULES_DIR)
  withModuleLock(dirname(dir), basename(dir), () => {
    if (modulePathExists(rules)) return
    if (recoverMissingRules(dir, backup => validateRulesBackup(backup, dir))) return
    if (!modulePathExists(join(dir, MODULE_DEFINITION_FILE))) return
    const identity = moduleDirectoryIdentity(dir)
    const { text } = readDefinitionText(dir)
    const snapshot = snapshotFromText(dir, text)
    const files = moduleFiles(snapshot)
    const stage = createModuleStage(dir, '.rules-recovery-')
    try {
      initializeNamedModuleFiles(stage, files)
      if (moduleDirectoryIdentity(dir) !== identity) throw sourceConflict()
      assertSource(snapshot)
      projectedSnapshot(snapshot)
      if (!modulePathExists(rules)) renameSync(join(stage, RULES_DIR), rules)
    } finally {
      try { rmSync(stage, { recursive: true, force: true }) } catch {}
    }
  })
}

export function materializeModuleDocument(directory: string, doc: ModuleDefinitionSnapshot['doc'], validate?: (snapshot: ModuleDefinitionSnapshot, read: (file: string, encoding: 'utf8') => string) => void, builtinSource?: string): void {
  const dir = canonicalDirectory(directory)
  assertModuleId(basename(dir))
  const snapshot = validateModuleDefinitionDocument(dir, doc, doc.toString())
  initializeNamedModuleFiles(dir, moduleFiles(snapshot, validate, builtinSource))
}

function moduleFiles(snapshot: ModuleDefinitionSnapshot, validate?: (snapshot: ModuleDefinitionSnapshot, read: (file: string, encoding: 'utf8') => string) => void,
  builtinSource?: string): Record<string, string> {
  const { dir } = snapshot
  const { dependencies } = projections.get(snapshot)!
  validate?.(snapshot, (file, encoding) => {
    const bytes = readFileSync(file)
    recordDependency(dependencies, file, revisionOf(bytes))
    return bytes.toString(encoding)
  })
  const packageRoot = canonicalDirectory(packageModulesDir())
  const fallback = join(packageRoot, basename(dir))
  if (builtinSource !== fallback && [...dependencies.keys()].some(file => file.startsWith(fallback + sep))) {
    const definition = join(fallback, MODULE_DEFINITION_FILE)
    const revision = templateDependencyRevision(definition)
    assertModuleDefinitionSource(packageRoot, basename(dir))
    recordDependency(dependencies, definition, revision)
  }
  return namedModuleFiles(snapshot)
}

function readDefinitionText(directory: string): { dir: string; text: string } {
  let dir: string
  try { dir = canonicalDirectory(directory); assertModuleId(basename(dir)); assertPlain(join(dir, MODULE_DEFINITION_FILE)) }
  catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error)) }
  const bytes = readFileSync(join(dir, MODULE_DEFINITION_FILE))
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return { dir, text }
}

const sourceConflict = (): ModuleWriteError => rulesConflict('写入前模块再次变化，请重新读取')
function assertSource(snapshot: ModuleDefinitionSnapshot): void {
  assertPlain(snapshot.file)
  if (revisionOf(readFileSync(snapshot.file)) !== snapshot.revision) throw sourceConflict()
}

function parseLocal(text: string) {
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length) throw new ModuleWriteError(doc.errors[0]!.message)
  return doc
}

export function readNamedModuleMeta(directory: string, verifyBytes = false) {
  const dir = canonicalDirectory(directory)
  if (dirname(dir) === canonicalDirectory(packageModulesDir())) {
    const { text } = readDefinitionText(dir)
    const doc = parseDefinition(text)
    const source: unknown = doc.toJS()
    assertCanonicalRuleSource(source)
    if (source.id !== undefined && source.id !== basename(dir)) throw new ModuleWriteError('模块定义身份不匹配')
    return { dir, source, revision: revisionOf(text), declaredKeys: Object.keys(source), settings: undefined, doc, text }
  }
  const settings = readNamedRuleSettings(dir, verifyBytes)
  if (settings.module.id !== undefined && settings.module.id !== basename(dir)) throw new ModuleWriteError('模块定义身份不匹配')
  const declaredKeys = new Set(Object.keys(settings.module))
  if (settings.rules.size) declaredKeys.add('rules')
  if (Object.hasOwn(settings.value as object, 'variablesEnabled')) declaredKeys.add('variablesEnabled')
  return { dir, source: settings.module, revision: settings.textRevision, declaredKeys: [...declaredKeys], settings }
}

type NamedYaml = { doc: ReturnType<typeof parseDocument>; value: unknown; textRevision: string }
function readNamedYaml(rules: string, file: string, previous?: NamedYaml): NamedYaml {
  try {
    const bytes = readNamedRuleBytes(rules, file)
    const textRevision = revisionOf(bytes)
    if (previous?.textRevision === textRevision) return previous
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const doc = parseLocal(text)
    return { doc, value: doc.toJS(), textRevision }
  } catch (error) {
    throw new ModuleWriteError(file + '：' + String((error as Error).message ?? error), 400, 'module-broken')
  }
}

type NamedSettings = NamedYaml & { module: Record<string, unknown>; rules: Map<string, RuleSettings>; variablesEnabled: boolean; variableGroup?: string; revision: string }
const settingsCache = new Map<string, { stamp: string; settings: NamedSettings }>()
function readNamedRuleSettings(dir: string, verifyBytes = false): NamedSettings {
  let stamp: string
  try { stamp = namedRuleFileStamp(dir, RULES_SETTINGS_FILE) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new ModuleWriteError('缺少 rules/_settings.yml，请重新安装或导入模块')
  }
  const cached = settingsCache.get(dir)
  if (!verifyBytes && cached?.stamp === stamp) return cached.settings
  const yaml = readNamedYaml(namedRulesDirectory(dir), RULES_SETTINGS_FILE, cached?.settings)
  if (cached && yaml === cached.settings) {
    cached.stamp = stamp
    return cached.settings
  }
  const settings = parseNamedSettings(yaml, basename(dir))
  if (settingsCache.size >= 32) settingsCache.delete(settingsCache.keys().next().value!)
  settingsCache.set(dir, { stamp, settings })
  return settings
}

function parseNamedSettings(yaml: NamedYaml, moduleId: string): NamedSettings {
  const { doc, value, textRevision } = yaml
  const states = doc.get('rules', true)
  if (!record(value) || !record(value.module)) throw new ModuleWriteError('_settings.yml 缺少 module 定义，请重新安装或导入模块')
  if (!record(value.rules) || !isMap(states) || (value.variablesEnabled !== undefined && typeof value.variablesEnabled !== 'boolean')) {
    throw new ModuleWriteError('_settings.yml：规则状态或变量开关格式无效')
  }
  readModuleLayerSettings(value.module)
  assertCanonicalRuleSource(value.module)
  const rules = new Map<string, RuleSettings>()
  for (const pair of states.items) {
    const id = String(pair.key)
    assertRuleFileId(id)
    const state = value.rules[id]
    if (!record(state) || !Number.isSafeInteger(state.order) || (state.order as number) < 0) {
      throw new ModuleWriteError('_settings.yml：规则 ' + id + ' 的顺序无效')
    }
    rules.set(id, Object.fromEntries(['order', ...RULE_SETTING_KEYS]
      .filter(key => Object.hasOwn(state, key)).map(key => [key, state[key]])) as unknown as RuleSettings)
  }
  const variableGroup = normalizeVariableGroup(value.module.variableGroup, moduleId)
  return { doc, value, textRevision, module: value.module, rules, variablesEnabled: value.variablesEnabled !== false, variableGroup,
    revision: digest([Array.from(rules), value.variablesEnabled !== false, ...(variableGroup ? [variableGroup] : [])]) }
}

function validateRulesBackup(backup: string, dir: string): void {
  const settings = parseNamedSettings(readNamedYaml(backup, RULES_SETTINGS_FILE), basename(dir))
  if (settings.module.id !== undefined && settings.module.id !== basename(dir)) throw new ModuleWriteError('规则备份的模块身份不匹配')
  const variables = readNamedYaml(backup, RULES_VARIABLES_FILE).value
  const bodies = new Map(Array.from(settings.rules.keys(), id => [id, readNamedRuleBody(backup, id)]))
  projection({ ...namedSource(settings, {}, bodies), variables }, dir)
}

type NamedBody = NamedYaml & { content: RuleContent; revision: string }
export function readNamedRuleBody(rules: string, id: string, previous?: NamedBody): NamedBody {
  const name = id + '.yml'
  const yaml = readNamedYaml(rules, name, previous)
  if (yaml === previous) return previous
  const { value } = yaml
  if (!record(value) || value.id !== id) throw new ModuleWriteError(name + '：规则身份不匹配')
  const content = withoutRuleSettings(value)
  return { ...yaml, content: content as unknown as RuleContent, revision: digest(value) }
}

type NamedVariables = NamedYaml & { value: Record<string, string>; revision: string }
export function readNamedVariables(dir: string, previous?: NamedVariables): NamedVariables {
  const yaml = readNamedYaml(namedRulesDirectory(dir), RULES_VARIABLES_FILE, previous)
  if (yaml === previous) return previous
  const { doc, value, textRevision } = yaml
  try { assertVariableValues(value) } catch (error) {
    throw new ModuleWriteError('variables.yml：' + String((error as Error).message ?? error))
  }
  return { doc, value, revision: digest(value), textRevision }
}

export function namedDefinitionRevision(settings: NamedSettings,
  variables: ReturnType<typeof readNamedVariables>, bodyRevision: (id: string) => string): string {
  return digest([settings.textRevision, variables.textRevision, Array.from(settings.rules.keys(), bodyRevision)])
}

type NamedDocuments = { settings: NamedSettings; variables: ReturnType<typeof readNamedVariables>; bodies: Map<string, ReturnType<typeof readNamedRuleBody>> }
const namedDocuments = new WeakMap<ModuleDefinitionSnapshot, NamedDocuments>()

function namedSource(settings: NamedSettings, variables: Record<string, string>,
  bodies: Map<string, ReturnType<typeof readNamedRuleBody>>): Record<string, unknown> {
  const source = { ...settings.module }
  if (settings.rules.size || Object.hasOwn(source, 'rules')) {
    source.rules = Array.from(settings.rules, ([id, state]) => ruleWithSettings(bodies.get(id)!.content, state))
  }
  const order = (source.configOrder ?? {}) as Record<string, number>
  let tail: number | undefined
  for (const [id, state] of settings.rules) {
    if (!Object.hasOwn(order, id)) tail ??= nextModuleConfigSequence(order)
    const implied = Object.hasOwn(order, id) ? order[id] : tail
    if (state.order !== implied) {
      source.configOrder = { ...order, ...Object.fromEntries(Array.from(settings.rules, ([rule, entry]) => [rule, entry.order])) }
      break
    }
    if (!Object.hasOwn(order, id)) tail! += 10
  }
  if (Object.keys(variables).length || Object.hasOwn(source, 'variables')) source.variables = variables
  if (Object.hasOwn(settings.value as object, 'variablesEnabled')) source.variablesEnabled = settings.variablesEnabled
  return source
}

function readNamedDefinition(directory: string, validateRules: boolean, previous?: ModuleDefinitionSnapshot): ModuleDefinitionSnapshot {
  const meta = readNamedModuleMeta(directory, previous !== undefined)
  const settings = meta.settings
  if (!settings) return snapshotFromDocument(meta.dir, meta.text, () => meta.doc, meta.source, {}, undefined, validateRules)
  const previousDocuments = previous?.dir === meta.dir ? namedDocuments.get(previous) : undefined
  const variables = readNamedVariables(meta.dir, previousDocuments?.variables)
  const rulesDir = namedRulesDirectory(meta.dir)
  const bodies = new Map(Array.from(settings.rules.keys(), id => [id, readNamedRuleBody(rulesDir, id, previousDocuments?.bodies.get(id))]))
  const source = namedSource(settings, variables.value, bodies)
  const generation = namedDefinitionRevision(settings, variables, id => bodies.get(id)!.textRevision)
  const snapshot = snapshotFromDocument(meta.dir, undefined, () => {
    const doc = settings.doc.clone()
    doc.contents = doc.get('module', true) as typeof doc.contents
    expandRuleAliases(doc, settings.module)
    return doc
  }, source, {}, { revision: generation, revisions: {
    settings: settings.revision, variables: variables.revision, rules: Object.fromEntries(Array.from(bodies, ([id, body]) => [id, body.revision])),
  } }, validateRules)
  namedDocuments.set(snapshot, { settings, variables, bodies })
  return snapshot
}

export function loadModuleDefinition(directory: string, previous?: ModuleDefinitionSnapshot): ModuleDefinitionSnapshot {
  return readNamedDefinition(directory, false, previous)
}

export function loadValidatedModuleDefinition(directory: string): ModuleDefinitionSnapshot {
  return readNamedDefinition(directory, true)
}

export function readModuleDeclaredKeys(directory: string): Set<string> {
  return new Set(readNamedModuleMeta(directory).declaredKeys)
}

export function readModuleVariableMembers(directory: string) {
  const meta = readNamedModuleMeta(directory)
  const settings = meta.settings
  if (!settings) return snapshotFromDocument(meta.dir, meta.text, () => meta.doc, meta.source, {}, undefined, false)
  const variables = readNamedVariables(meta.dir)
  return { variables: variables.value, variablesEnabled: settings.variablesEnabled, variableGroup: settings.variableGroup,
    revisions: { variables: variables.revision, settings: settings.revision } }
}

export function assertModuleDefinitionFormat(directory: string): void {
  readNamedModuleMeta(directory)
}

function mergeRuleComments(target: { comment?: string | null; commentBefore?: string | null }, source: typeof target): void {
  for (const key of ['commentBefore', 'comment'] as const) {
    if (source[key] && !target[key]?.includes(source[key])) {
      target[key] = target[key] ? target[key] + '\n' + source[key] : source[key]
    }
  }
}

function renameConflictingAnchors(node: Parameters<typeof visit>[0], nextSuffix: Map<string, number>): void {
  const renamed = new Map<string, string>()
  visit(node, (_key, item) => {
    if (isAlias(item)) item.source = renamed.get(item.source) ?? item.source
    else if (isNode(item) && item.anchor) {
      const original = item.anchor
      let name = original
      let suffix = nextSuffix.get(original)
      if (suffix !== undefined) {
        do { name = original + suffix++ } while (nextSuffix.has(name))
        nextSuffix.set(original, suffix)
      }
      renamed.set(original, name)
      nextSuffix.set(name, 2)
      item.anchor = name
    }
  })
}

export function readModuleDefinitionExport(directory: string): {text: string; revision: string} {
  return serializeModuleDefinition(loadValidatedModuleDefinition(directory))
}

export function serializeModuleDefinition(snapshot: ModuleDefinitionSnapshot): { text: string; revision: string } {
  const files = namedDocuments.get(snapshot)
  if (!files) return { text: snapshot.text, revision: snapshot.revision }
  const base = snapshot.doc
  const rules = base.get('rules', true)
  const anchors = new Map<string, number>()
  const settingsDoc = files.settings.doc.clone()
  renameConflictingAnchors(settingsDoc, anchors)
  const metadata = settingsDoc.get('module', true) as YAMLMap
  for (const { key, value } of metadata.items) {
    const field = String(key)
    if (field !== 'rules' && field !== 'variables' && field !== 'configOrder') base.set(field, value)
  }
  if (Object.hasOwn(snapshot.source, 'variables')) {
    const original = files.variables.doc
    const node = (original.contents as YAMLMap).clone() as YAMLMap
    mergeRuleComments(node, original)
    renameConflictingAnchors(node, anchors)
    base.set('variables', node)
  }
  if (isSeq(rules)) {
    const settings = settingsDoc.get('rules', true) as YAMLMap
    const order = base.get('configOrder', true)
    const states = new Map(settings.items.map(({ key, value }) => [String(key), value]))
    const positions = new Map(isMap(order) ? order.items.map(({ key, value }) => [String(key), value]) : [])
    rules.items = (snapshot.source.rules as RuleDefinition[]).map(rule => {
      const original = files.bodies.get(rule.id)!.doc
      const node = (original.contents as YAMLMap).clone() as YAMLMap
      renameConflictingAnchors(node, anchors)
      const state = states.get(rule.id)
      reconcileYaml(base, node, original.toJS(), rule)
      mergeRuleComments(node, original)
      if (isNode(state)) mergeRuleComments(node, state)
      if (isMap(state)) {
        for (const { key, value } of state.items) {
          if (!isScalar(key) || !isNode(value) || !Object.hasOwn(files.settings.rules.get(rule.id)!, String(key.value))) continue
          const target = key.value === 'order' ? positions.get(rule.id) : node.get(key.value, true)
          if (key.value === 'order' || isNode(target)) {
            let receiver = isNode(target) ? target : node
            if (key.value === 'order' && isMap(order) && isNode(target)) {
              receiver = value
              order.set(rule.id, receiver)
            } else if (key.value !== 'order') {
              receiver = value
              node.set(key.value, receiver)
            }
            mergeRuleComments(receiver, key)
            mergeRuleComments(receiver, value)
          }
        }
      }
      return node
    })
  }
  const enabled = settingsDoc.get('variablesEnabled', true)
  if (isNode(enabled) && base.has('variablesEnabled')) {
    const key = (settingsDoc.contents as YAMLMap).items.find(pair => String(pair.key) === 'variablesEnabled')?.key
    if (isNode(key)) mergeRuleComments(enabled, key)
    base.set('variablesEnabled', enabled)
  }
  preserveSettingsAliasOrder(base)
  expandRuleAliases(base, snapshot.source)
  const text = serializeWithoutSharedAlias(base, snapshot.source, '导出会改变 YAML 共享引用')
  return { text, revision: snapshot.revision }
}

function capabilityIndices(before: unknown[], after: unknown[]) {
  const available = new Set(before.keys())
  const indices = new Map<number, number>()
  for (const fields of [['use', 'audience', 'tools'], ['use', 'audience'], ['use']]) {
    for (const [index, next] of after.entries()) {
      if (indices.has(index) || !record(next)) continue
      for (const previous of available) {
        const entry = before[previous]
        if (!record(entry) || !fields.every(key => isDeepStrictEqual(entry[key], next[key]))) continue
        indices.set(index, previous)
        available.delete(previous)
        break
      }
    }
  }
  return indices
}

function reconcileYaml(doc: ModuleDefinitionSnapshot['doc'], node: unknown, before: unknown, after: unknown): unknown {
  if (isDeepStrictEqual(before, after)) return node
  if (isMap(node) && record(before) && record(after)) {
    for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) node.delete(key)
    for (const [key, child] of Object.entries(after)) node.set(key, reconcileYaml(doc, node.get(key, true), before[key], child))
    return node
  }
  if (isSeq(node) && Array.isArray(before) && Array.isArray(after)) {
    if (node === doc.getIn(['module', 'capabilities'], true)) {
      const indices = capabilityIndices(before, after)
      node.items = after.map((entry, index) => {
        const at = indices.get(index)
        return at === undefined ? doc.createNode(entry) : reconcileYaml(doc, node.items[at], before[at], entry)
      })
      return node
    }
    const byId = new Map(before.flatMap((v, i) => record(v) && typeof v.id === 'string' ? [[v.id, i] as const] : []))
    const items = node.items
    node.items = after.map((v,i) => {
      const at = record(v) && typeof v.id === 'string' ? byId.get(v.id) : i
      return reconcileYaml(doc, at === undefined ? undefined : items[at], at === undefined ? undefined : before[at], v)
    })
    return node
  }
  const replacement = doc.createNode(after)
  if (isNode(node)) {
    replacement.comment = node.comment
    replacement.commentBefore = node.commentBefore
    if (isScalar(node) && isScalar(replacement)) {
      replacement.type = node.type
      replacement.anchor = node.anchor
    }
  }
  return replacement
}

export function reconcileNamedRuleDocument(original: ModuleDefinitionSnapshot['doc'], value: unknown): string {
  const doc = original.clone()
  reconcileYaml(doc, doc.contents, doc.toJS(), value)
  return serializeWithoutSharedAlias(doc, value, '保存会改变 YAML 共享引用')
}

export function assertModuleDefinitionCurrent(snapshot: ModuleDefinitionSnapshot): void {
  assertNoModuleLinks(snapshot.dir)
  const files = namedDocuments.get(snapshot)
  projectedSnapshot(snapshot)
  if (!files) return assertSource(snapshot)
  const rules = namedRulesDirectory(snapshot.dir)
  const check = (name: string, previous: NamedYaml) => {
    if (revisionOf(readNamedRuleBytes(rules, name)) !== previous.textRevision) throw sourceConflict()
  }
  check(RULES_SETTINGS_FILE, files.settings)
  check(RULES_VARIABLES_FILE, files.variables)
  for (const [id, body] of files.bodies) check(id + '.yml', body)
}

export function commitModuleDefinition(snapshot: ModuleDefinitionSnapshot, next: string | ModuleDefinitionSnapshot['doc'],
  prepared?: ModuleDefinitionSnapshot, renamed: ReadonlyMap<string, string> = new Map()): ModuleDefinitionSnapshot {
  const text = typeof next === 'string' ? next : next.toString()
  const candidate = prepared?.dir === snapshot.dir && prepared.text === text ? prepared
    : typeof next === 'string' ? snapshotFromText(snapshot.dir, text) : validateModuleDefinitionDocument(snapshot.dir, next, text)
  const projected = projections.get(candidate)!.projected
  if (isDeepStrictEqual(candidate.source, snapshot.source)) {
    assertModuleDefinitionCurrent(snapshot)
    projectedSnapshot(candidate)
    return snapshot
  }
  const documents = namedDocuments.get(snapshot)!

  const states = { ...projected.settings }
  const ids = projected.contents.map(body => body.id)
  const currentIds = [...documents.settings.rules.keys()]
  const fileKey = (id: string) => process.platform === 'win32' ? id.toLowerCase() : id
  const existingIds = new Set(currentIds.map(fileKey))
  const oldState = documents.settings.value as { rules: Record<string, Record<string, unknown>> }
  const metadata = moduleMetadata(candidate.source, new Map(Object.entries(states)))
  const stateValue = { ...oldState, rules: Object.fromEntries(ids.map(id => {
    const { order: _order, ...previous } = oldState.rules[renamed.get(id) ?? id] ?? {}
    return [id, { ...withoutRuleSettings(previous), ...states[id] }]
  })), module: metadata } as Record<string, unknown>
  if (Object.hasOwn(candidate.source, 'variablesEnabled')) stateValue.variablesEnabled = projected.variablesEnabled
  else delete stateValue.variablesEnabled
  const updates = new Map<string, string>()
  for (const body of projected.contents) {
    const original = documents.bodies.get(renamed.get(body.id) ?? body.id)
    if (!original || !isDeepStrictEqual(original.content, body)) {
      updates.set(body.id + '.yml', original ? reconcileNamedRuleDocument(original.doc, body) : yaml(body))
    }
  }
  if (!isDeepStrictEqual(documents.variables.value, projected.variables)) {
    updates.set(RULES_VARIABLES_FILE, reconcileNamedRuleDocument(documents.variables.doc, projected.variables))
  }
  if (!isDeepStrictEqual(ids, currentIds) || !isDeepStrictEqual(documents.settings.value, stateValue)) {
    const doc = documents.settings.doc.clone()
    reconcileYaml(doc, doc.contents, doc.toJS(), stateValue)
    const rules = doc.get('rules', true) as YAMLMap
    const byId = new Map(rules.items.map(item => [String(item.key), item]))
    rules.items = ids.map(id => byId.get(id)!)
    updates.set(RULES_SETTINGS_FILE, serializeWithoutSharedAlias(doc, stateValue, '保存会改变 YAML 共享引用'))
  }

  const names = new Set(ids)
  const removed = currentIds.filter(id => !names.has(id))
  const apply = (dir: string) => {
    for (const id of ids) {
      if (!existingIds.has(fileKey(id)) && lstatSync(join(dir, RULES_DIR, id + '.yml'), { throwIfNoEntry: false })) {
        throw rulesConflict(id + '.yml 已存在且不属于当前规则，未覆盖')
      }
    }
    for (const id of removed) removeNamedRuleFile(dir, id + '.yml')
    for (const [name, content] of updates) writeNamedRuleFile(dir, name, content)
  }
  const verify = () => {
    assertModuleDefinitionCurrent(snapshot)
    projectedSnapshot(candidate)
  }
  const { dir } = snapshot
  return withModuleLock(dirname(dir), basename(dir), () => {
    if (removed.length || updates.size > 1) swapModuleRules(dir, apply, verify)
    else {
      verify()
      apply(dir)
    }
    return loadModuleDefinition(dir, snapshot)
  })
}

export function withModuleDefinition(
  directory: string,
  mutate: (doc: ReturnType<typeof parseDocument>, source: Record<string, unknown>) => void,
  options: { owns: readonly string[] },
): ModuleDefinitionSnapshot {
  const snapshot = loadModuleDefinition(directory)
  const before = snapshot.doc.toJS()
  mutate(snapshot.doc, snapshot.source)
  assertUnownedUnchanged(before, snapshot.doc, options.owns, 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
  return commitModuleDefinition(snapshot, snapshot.doc)
}
