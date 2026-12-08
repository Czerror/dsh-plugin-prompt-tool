/**
 * 本文件拥有**模块定义读写与规则切片投影**：已安装模块由清单与规则成员组成，读取时验证同一提交的身份和摘要。
 *
 * 写事务原语（锁、版本摘要、共享引用守卫、错误协议）来自 `module-write.ts`。
 */
import { cpSync, lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packageModulesDir } from './module-dirs.ts'
import { isDeepStrictEqual } from 'node:util'
import { Document, isAlias, isMap, isNode, isPair, isScalar, isSeq, parseDocument, visit } from 'yaml'
import type { RuleContent, RuleDefinition, RuleRevisions, RuleSettings } from '../shared/rules.ts'
import { nextConfigSequence } from '../shared/module-config-order.ts'

/** host 侧尾部序号：shared 抛普通 Error，这里转 ModuleWriteError（路由按 400/409 处理）。 */
export function nextModuleConfigSequence(current: Record<string, number>, reserved: readonly number[] = []): number {
  try { return nextConfigSequence(current, reserved) } catch (error) { throw new ModuleWriteError(error instanceof Error ? error.message : String(error)) }
}
import { assertModuleId, assertModuleDefinitionSource, assertModuleTree } from './module-install.ts'
import { installModuleDirectory } from './module-install-transaction.ts'
import { directoryVersionOf } from './preview-revision.ts'
import { serializeWithoutSharedAlias, assertPlain, assertUnownedUnchanged, canonicalDirectory, ModuleWriteError, record, revisionOf, SHARED_ALIAS_CODE, withModuleLock } from './module-write.ts'
import { initializeNamedModuleFiles, moduleLocalObjectStamp, namedRuleFileStamp, publishNamedModuleManifest, readModuleLocalCommit, readModuleLocalObject, readNamedModuleManifest, readNamedRuleFile, removeNamedRuleFile, MODULE_LOCAL_COMMIT_FILE, writeModuleLocalObject, writeNamedRuleFile } from './module-local-state.ts'
import type { ModuleLocalCommit, NamedModuleManifest } from './module-local-state.ts'
import { MODULE_DEFINITION_FILE, RULES_DIR, RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
// 引擎是规则语义的唯一校验器。
import { assertRuleId, compileRules } from '../../engine/rule-spec.mjs'
// 保留名由插值器的内建与动态宏目录共同定义。
import { isReservedInterpolationName } from '../../engine/interpolate.mjs'
import { loadTemplate } from '../../engine/schema.mjs'
import { assertModuleAssetReference, resolveModuleReadPath } from './module-file-path.ts'
import { assertNoModuleLinks } from './module-install.ts'

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  return record(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value
}
export const ruleValueRevision = (value: unknown): string => revisionOf(JSON.stringify(stable(value)))
const digest = ruleValueRevision
const yaml = (value: unknown): string => new Document(value).toString()

/** 两级持久变量共用边界；错误只标识键，不输出变量内容。 */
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

/** 文件身份校验不依赖操作系统是否区分大小写。 */
export function assertRuleFileId(id: unknown): asserts id is string {
  assertRuleId(id)
  if (typeof id !== 'string' || id.startsWith('_') || id.toLowerCase() === 'variables'
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id) || /[. ]$/.test(id)) throw new ModuleWriteError(`规则标识是保留文件名：${String(id)}`)
}

/**
 * module.yml 的形状校验：**只拒绝结构错误**，旧内容按白名单加载。
 *
 * 旧格式（`promptConfigs` / `triggers` / 退役引擎名 / 旧规则快捷键 / 旧模型键）不再阻断加载：
 * 定义照常读取，未注册的参数由 `readModuleLayerSettings` 的键白名单过滤，旧内容不参与执行。
 * 语法迁移不在产品内提供——用户自行改写 `rules`，或交给内置技能由模型完成。
 */
export function assertCanonicalRuleSource(source: unknown): asserts source is Record<string, unknown> {
  if (!record(source)) throw new ModuleWriteError('module.yml 必须是对象')
  if (Object.hasOwn(source, 'persona')) throw new ModuleWriteError('顶层 persona 已退役；请手工重建为 rules 中的 persona 动作', 400, 'persona-format-retired')
  if (source.rules !== undefined && !Array.isArray(source.rules)) throw new ModuleWriteError('module.yml.rules 必须是数组')
  if (typeof source.composition === 'string' && source.composition.startsWith('./') && !source.composition.includes('\n')) {
    assertModuleAssetReference(source.composition, 'composition')
  }
  const retired = ['character-tools', 'world-book-tools', 'session-var-tools']
  const names = [...(Array.isArray(source.modules) ? source.modules : []), ...Object.keys(record(source.moduleConfigs) ? source.moduleConfigs : {})]
  if (names.some(name => retired.includes(String(name)))) throw new ModuleWriteError('旧角色/世界书/会话变量能力已退役；请重新导入或显式转换为模块工具')
}

export function rulePromptConfigOptions(directory: string, strategy?: unknown, dependOn?: (file: string) => void, fromPackage?: (file: unknown) => unknown) {
  const templateBaseUrl = pathToFileURL(join(directory, MODULE_DEFINITION_FILE))
  const strategyDir = typeof strategy !== 'string' || strategy.length === 0 ? undefined
    : isAbsolute(strategy) ? pathToFileURL(strategy).href : new URL(strategy, templateBaseUrl).href
  const templateModuleRoot = pathToFileURL(directory.replace(/[\\/]?$/, '/'))
  return { templateBaseUrl, templateModuleRoot, strategyDir, loadTemplate: (file: unknown): unknown => {
    if (typeof file !== 'string' || file.length === 0) return fromPackage?.(file)
    const target = fileURLToPath(new URL(file, templateBaseUrl))
    const path = relative(directory, target).split(sep).join('/')
    assertModuleAssetReference(path, 'templateFile')
    if (fromPackage) return fromPackage(file)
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
}
interface Projection {
  contents: RuleContent[]
  settings: Record<string, RuleSettings>
  variables: Record<string, string>
  variablesEnabled: boolean
  revisions: RuleRevisions
}
export interface ModuleDefinitionValidationOptions {
  /** 交换预览只从上传文件与可信包内资产读取模板，禁止访问真实用户目标目录。 */
  loadTemplate?: (file: unknown) => unknown
}

function projection(source: Record<string, unknown>, directory: string, validation: ModuleDefinitionValidationOptions = {}, dependOn?: (file: string) => void, validateRules = true): Projection {
  assertCanonicalRuleSource(source)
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
  const configs = record(source.moduleConfigs) ? source.moduleConfigs : {}
  const options = record(configs['rule-engine']) ? configs['rule-engine'] : {}
  if (validateRules) try {
    compileRules(rules, { moduleId: basename(directory), configOrder: order, variables, variablesEnabled,
      promptConfigOptions: rulePromptConfigOptions(directory, options.strategyDir, dependOn, validation.loadTemplate) })
  } catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error)) }
  const contents: RuleContent[] = []
  const settings: Record<string, RuleSettings> = Object.create(null)
  const ruleRevisions: Record<string, string> = Object.create(null)
  let tail: number | undefined
  for (const rule of rules) {
    const { enabled, group, groupScope, exclusive, ...content } = rule
    contents.push(content)
    let sequence = order[rule.id]
    if (sequence === undefined) {
      // 只有真正需要分配时才计算；所有卡都有号时，MAX_SAFE_INTEGER 的既有序号不会触发上限检查。
      tail ??= nextModuleConfigSequence(order)
      sequence = tail
      tail += 10
    }
    if (!Number.isSafeInteger(sequence)) throw new ModuleWriteError('规则顺序超出安全整数范围')
    settings[rule.id] = { order: sequence, ...(enabled === undefined ? {} : { enabled }), ...(group === undefined ? {} : { group }), ...(groupScope === undefined ? {} : { groupScope }), ...(exclusive === undefined ? {} : { exclusive }) }
    ruleRevisions[rule.id] = digest(content)
  }
  const state = { rules: settings, variablesEnabled }
  const revisions: RuleRevisions = { rules: ruleRevisions, settings: digest(state), variables: digest(variables) }
  return { contents, settings, variables, variablesEnabled, revisions }
}

// 同名包内资产回退时，用户资产的缺失也是快照依赖。
export function templateDependencyRevision(file: string): string | undefined {
  assertNoModuleLinks(file)
  try { return revisionOf(readFileSync(file)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

// 投影仅对应不可变原文；调用方可编辑的 doc/source 不作为缓存键或缓存内容。
const projections = new WeakMap<ModuleDefinitionSnapshot, { text: string; dir: string; projected: Projection; dependencies: Map<string, string | undefined> }>()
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

function snapshotFromText(dir: string, text: string, validation: ModuleDefinitionValidationOptions = {}): ModuleDefinitionSnapshot {
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length > 0) throw new ModuleWriteError(`模块 YAML 无法解析：${doc.errors[0]!.message}`)
  const source: unknown = doc.toJS()
  return snapshotFromDocument(dir, text, doc, source, validation)
}

function snapshotFromDocument(dir: string, raw: string | undefined, doc: ReturnType<typeof parseDocument>, source: unknown, validation: ModuleDefinitionValidationOptions = {},
  commit?: Pick<ModuleLocalCommit, 'generation' | 'declaredKeys'>, validateRules = true): ModuleDefinitionSnapshot {
  assertCanonicalRuleSource(source)
  if (source.id !== undefined && source.id !== basename(dir)) throw new ModuleWriteError('模块定义身份不匹配')
  readModuleLayerSettings(source)
  const revision = commit?.generation ?? revisionOf(raw!)
  const dependencies = new Map<string, string | undefined>()
  const projected = projection(source, dir, validation, file => {
    recordDependency(dependencies, file, templateDependencyRevision(file))
  }, validateRules)
  const configOrder = Object.fromEntries(Object.entries(projected.settings).map(([id, settings]) => [id, settings.order]))
  const rules = projected.contents.map(content => { const { order: _order, ...settings } = projected.settings[content.id]!; return { ...content, ...settings } }).sort((left, right) => configOrder[left.id]! - configOrder[right.id]!)
  let document: typeof doc | undefined = raw === undefined ? undefined : doc
  let text = raw
  const snapshot = { dir, file: commit === undefined ? join(dir, MODULE_DEFINITION_FILE) : join(dir, RULES_DIR, MODULE_LOCAL_COMMIT_FILE),
    get doc() {
      if (document === undefined) {
        document = doc
        if (commit?.declaredKeys.includes('rules')) document.set('rules', document.createNode(source.rules))
        text = document.toString()
      }
      return document
    },
    get text() { return text ??= this.doc.toString() },
    source, revision, revisions: projected.revisions, rules, configOrder, variables: projected.variables, variablesEnabled: projected.variablesEnabled }
  projections.set(snapshot, { dir, projected, dependencies, get text() { return snapshot.text } })
  projectedSnapshot(snapshot)
  return snapshot
}

/** 导入、预览与规则 validateOnly 复用同一完整定义校验，不访问或写入切片。 */
export function validateModuleDefinitionText(directory: string, text: string, options: ModuleDefinitionValidationOptions = {}, previous?: ModuleDefinitionSnapshot): ModuleDefinitionSnapshot {
  if (previous?.dir === directory) projectedSnapshot(previous)
  return snapshotFromText(directory, text, options)
}

export function assertSlicableAliases(doc: ModuleDefinitionSnapshot['doc']): Pick<ModuleLocalCommit, 'hasSourceAliases' | 'aliasRuleIds'> {
  const anchors = new Map<string, { field: string; id?: string }>()
  const ruleIds = new Set<string>()
  let found = false
  let unclassified = false
  visit(doc, (_key, node, parents) => {
    const pair = parents[2]
    if (!isPair(pair) || !isScalar(pair.key)) return
    const field = String(pair.key.value)
    const rule = field === 'rules' && isSeq(parents[3]) ? parents[4] ?? node : undefined
    const ruleId = isMap(rule) ? rule.get('id') : undefined
    const id = typeof ruleId === 'string' ? ruleId : undefined
    if (isNode(node) && !isAlias(node) && node.anchor) anchors.set(node.anchor, { field, id })
    if (!isAlias(node)) return
    found = true
    const anchor = anchors.get(node.source)
    if (anchor !== undefined && (field === 'rules') !== (anchor.field === 'rules')) {
      throw new ModuleWriteError(`模块定义的 YAML 引用跨越规则与模块字段：${anchor.field} → ${field}`, 400, SHARED_ALIAS_CODE)
    }
    if (field === 'rules') {
      if (id && anchor?.id) { ruleIds.add(id); ruleIds.add(anchor.id) }
      else unclassified = true
    }
  })
  if (!found) return {}
  return { hasSourceAliases: true, ...(unclassified ? {} : { aliasRuleIds: [...ruleIds] }) }
}

/** 展开当前文档中已无法表达目标值的引用，保留仍有效的锚点与注释。 */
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
  walk(doc.contents, value)
}

/** 具名正文沿用原 AST；规则跨文件引用在独立文件中展开。 */
export function namedModuleFiles(snapshot: ModuleDefinitionSnapshot, source = snapshot.doc): Record<string, string> {
  const { contents, settings, variables, variablesEnabled } = projectedSnapshot(snapshot)
  const rules = source.get('rules', true)
  const originals = new Map(isSeq(rules) ? rules.items.flatMap(rule => isMap(rule) ? [[rule.get('id'), rule] as const] : []) : [])
  const values = new Map((source.toJS().rules as RuleDefinition[] | undefined)?.map(rule => [rule.id, rule]))
  const template = source.clone()
  template.comment = template.commentBefore = template.contents = null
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
    [RULES_SETTINGS_FILE, yaml({ rules: new Map(contents.map(body => [body.id, settings[body.id]])), variablesEnabled })],
    [RULES_VARIABLES_FILE, yaml(variables)],
  ])
}

function namedInputs(source: Record<string, unknown>): Record<string, unknown> {
  const { rules: _rules, variables: _variables, variablesEnabled: _enabled, ...inputs } = source
  return inputs
}

export function materializeModuleDefinition(directory: string, validate?: (snapshot: ModuleDefinitionSnapshot, read: (file: string, encoding: 'utf8') => string) => void,
  warn?: (message: string) => void): NamedModuleManifest {
  const dir = canonicalDirectory(directory)
  return withModuleLock(dirname(dir), basename(dir), () => {
    const existing = readNamedModuleManifest(dir)
    if (existing) return existing
    let legacy: ModuleLocalCommit | undefined
    let snapshot: ModuleDefinitionSnapshot
    let source: ModuleDefinitionSnapshot['doc']
    try {
      legacy = readModuleLocalCommit(dir)
      snapshot = legacy ? committedSnapshot(dir, legacy) : snapshotFromText(dir, readDefinitionText(dir).text)
      source = legacy ? parseLocal(readModuleLocalObject(dir, legacy.exportBase)) : snapshot.doc
    } catch (error) {
      legacy = readModuleLocalCommit(dir, true)
      if (!legacy) throw error
      snapshot = committedSnapshot(dir, legacy)
      source = parseLocal(readModuleLocalObject(dir, legacy.exportBase))
      warn?.(`模块 ${basename(dir)} 最新旧版提交不可用，迁移上一有效提交 ${legacy.generation}`)
    }
    if (!legacy) {
      validate?.(snapshot, (file, encoding) => {
        const bytes = readFileSync(file)
        recordDependency(projections.get(snapshot)!.dependencies, file, revisionOf(bytes))
        return bytes.toString(encoding)
      })
      const packageRoot = canonicalDirectory(packageModulesDir())
      const fallback = join(packageRoot, basename(dir)) + sep
      if ([...projections.get(snapshot)!.dependencies.keys()].some(file => file.startsWith(fallback))) {
        assertModuleDefinitionSource(packageRoot, basename(dir))
      }
      assertSource(snapshot)
    }
    const aliases = assertSlicableAliases(source)
    return initializeNamedModuleFiles(dir, namedModuleFiles(snapshot, source), {
      moduleId: basename(dir), declaredKeys: Object.keys(snapshot.source),
      exportBase: legacy?.exportBase ?? writeModuleLocalObject(dir, snapshot.text),
      inputs: writeModuleLocalObject(dir, yaml(namedInputs(snapshot.source))), ...aliases,
    })
  })
}

function readDefinitionText(directory: string): { dir: string; text: string } {
  let dir: string
  try { dir = canonicalDirectory(directory); assertModuleId(basename(dir)); assertPlain(join(dir, MODULE_DEFINITION_FILE)) }
  catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error)) }
  const bytes = readFileSync(join(dir, MODULE_DEFINITION_FILE))
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return { dir, text }
}

const sourceConflict = (): ModuleWriteError => new ModuleWriteError('写入前模块再次变化，请重新读取', 409, 'rules-conflict')
function assertSource(snapshot: ModuleDefinitionSnapshot): void {
  assertPlain(snapshot.file)
  if (revisionOf(readFileSync(snapshot.file)) !== snapshot.revision) throw sourceConflict()
}

function parseLocal(text: string) {
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length) throw new ModuleWriteError(doc.errors[0]!.message)
  return doc
}

function committedSnapshot(dir: string, commit: ModuleLocalCommit): ModuleDefinitionSnapshot {
  const object = (hash: string) => readModuleLocalObject(dir, hash)
  const inputs = parseLocal(object(commit.inputs))
  const source = inputs.toJS()
  assertCanonicalRuleSource(source)
  const settingsHash = commit.members[RULES_SETTINGS_FILE]!
  const state = parseCommittedState(object(settingsHash))
  const variables = parseLocal(object(commit.members[RULES_VARIABLES_FILE]!)).toJS()
  if (!record(state) || !record(state.rules) || !isDeepStrictEqual(source.variables ?? {}, variables)
    || (source.variablesEnabled !== false) !== state.variablesEnabled) throw new ModuleWriteError('模块清单与状态不一致')
  const settings = state.rules
  const rules = commit.ruleIds.map(id => {
    assertRuleFileId(id)
    const content = parseLocal(object(commit.members[id + '.yml']!)).toJS()
    const item = settings[id]
    if (!record(content) || content.id !== id || !record(item)) throw new ModuleWriteError('规则提交成员身份无效：' + id)
    const { order: _order, ...fields } = item
    return { ...content, ...fields }
  })
  if (commit.hasProcessRules !== undefined && commit.hasProcessRules !== rules.some(rule => rule.executionScope === 'process')) {
    throw new ModuleWriteError('模块提交的进程规则标记不一致')
  }
  if (commit.declaredKeys.includes('rules')) {
    source.rules = rules
  } else if (rules.length) throw new ModuleWriteError('未声明规则的模块含有规则成员')
  if (Object.keys(source).length !== commit.declaredKeys.length || commit.declaredKeys.some(k => !Object.hasOwn(source,k))) {
    throw new ModuleWriteError('模块提交的声明与输入不一致')
  }
  const snapshot = snapshotFromDocument(dir, undefined, inputs, source, {}, commit)
  if (state.variablesRevision !== snapshot.revisions.variables || state.settingsRevision !== snapshot.revisions.settings
    || !isDeepStrictEqual(Object.entries(settings), Object.entries(projectedSnapshot(snapshot).settings))) {
    throw new ModuleWriteError('模块提交的规则状态或顺序无效')
  }
  return snapshot
}

const verifiedInputs = new Map<string, { stamp: string; source: Readonly<Record<string, unknown>> }>()

export function freezeModuleValue<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) freezeModuleValue(item)
  }
  return value
}

function parseCommittedState(text: string): unknown {
  return text.startsWith('{') ? JSON.parse(text) : parseLocal(text).toJS()
}

function readManifestInputs(dir: string, manifest: NamedModuleManifest): Readonly<Record<string, unknown>> {
  const stamp = manifest.inputs + ':' + moduleLocalObjectStamp(dir, manifest.inputs)
  const cached = verifiedInputs.get(dir)
  if (cached?.stamp === stamp) return cached.source
  const source: unknown = parseLocal(readModuleLocalObject(dir, manifest.inputs)).toJS()
  assertCanonicalRuleSource(source)
  if (source.id !== undefined && source.id !== manifest.moduleId) throw new ModuleWriteError('模块身份不匹配')
  readModuleLayerSettings(source)
  if (verifiedInputs.size >= 32) verifiedInputs.delete(verifiedInputs.keys().next().value!)
  verifiedInputs.set(dir, { stamp, source: freezeModuleValue(source) })
  return source
}

export function readNamedModuleMeta(directory: string) {
  const dir = canonicalDirectory(directory)
  if (dirname(dir) === canonicalDirectory(packageModulesDir())) {
    const { text } = readDefinitionText(dir)
    const source: unknown = parseLocal(text).toJS()
    assertCanonicalRuleSource(source)
    return { dir, source, revision: revisionOf(text), declaredKeys: Object.keys(source), manifest: undefined }
  }
  const manifest = readNamedModuleManifest(dir)
  if (!manifest) throw new ModuleWriteError('缺少本地模块清单；请先安装或迁移模块')
  return { dir, source: readManifestInputs(dir, manifest), revision: manifest.generation, declaredKeys: manifest.declaredKeys, manifest }
}

type NamedYaml = { doc: ReturnType<typeof parseDocument>; value: unknown }
function readNamedYaml(dir: string, file: string): NamedYaml {
  try {
    const doc = parseLocal(readNamedRuleFile(dir, file))
    return { doc, value: doc.toJS() }
  } catch (error) {
    throw new ModuleWriteError(file + '：' + String((error as Error).message ?? error), 400, 'module-broken')
  }
}

type NamedSettings = NamedYaml & { rules: Map<string, RuleSettings>; variablesEnabled: boolean; revision: string }
const settingsCache = new Map<string, { stamp: string; settings: NamedSettings }>()
export function readNamedRuleSettings(dir: string): NamedSettings {
  const stamp = namedRuleFileStamp(dir, RULES_SETTINGS_FILE)
  const cached = settingsCache.get(dir)
  if (cached?.stamp === stamp) return cached.settings
  const { doc, value } = readNamedYaml(dir, RULES_SETTINGS_FILE)
  const states = doc.get('rules', true)
  if (!record(value) || !record(value.rules) || !isMap(states) || typeof value.variablesEnabled !== 'boolean') {
    throw new ModuleWriteError('_settings.yml：规则状态或变量开关格式无效')
  }
  const rules = new Map<string, RuleSettings>()
  for (const pair of states.items) {
    const id = String(pair.key)
    assertRuleFileId(id)
    const state = value.rules[id]
    if (!record(state) || !Number.isSafeInteger(state.order) || (state.order as number) < 0) {
      throw new ModuleWriteError('_settings.yml：规则 ' + id + ' 的顺序无效')
    }
    rules.set(id, Object.fromEntries(['order', 'enabled', 'group', 'groupScope', 'exclusive']
      .filter(key => Object.hasOwn(state, key)).map(key => [key, state[key]])) as unknown as RuleSettings)
  }
  const settings = { doc, value, rules, variablesEnabled: value.variablesEnabled,
    revision: digest([Array.from(rules), value.variablesEnabled]) }
  if (settingsCache.size >= 32) settingsCache.delete(settingsCache.keys().next().value!)
  settingsCache.set(dir, { stamp, settings })
  return settings
}

export function readNamedRuleBody(dir: string, id: string) {
  const name = id + '.yml'
  const { doc, value } = readNamedYaml(dir, name)
  if (!record(value) || value.id !== id) throw new ModuleWriteError(name + '：规则身份不匹配')
  const { enabled: _enabled, group: _group, groupScope: _scope, exclusive: _exclusive, ...content } = value
  return { doc, content: content as unknown as RuleContent, revision: digest(value) }
}

export function readNamedVariables(dir: string) {
  const { doc, value } = readNamedYaml(dir, RULES_VARIABLES_FILE)
  try { assertVariableValues(value) } catch (error) {
    throw new ModuleWriteError('variables.yml：' + String((error as Error).message ?? error))
  }
  return { doc, value, revision: digest(value) }
}

type RuleSummary = { context: string; members: bigint; rules: Record<string, string> }
const ruleSummaries = new Map<string, RuleSummary>()
const ruleMember = (id: string, revision: string): bigint => BigInt('0x' + digest([id, revision]))
const moduleGeneration = (context: string, members: bigint): string => digest([context, members.toString(16)])
const ruleContext = (manifest: string, settings: string, variables: string): string => digest([manifest, settings, variables])
type NamedDocuments = { summary: RuleSummary; settings: NamedSettings; variables: ReturnType<typeof readNamedVariables>; bodies: Map<string, ReturnType<typeof readNamedRuleBody>> }
const namedDocuments = new WeakMap<ModuleDefinitionSnapshot, NamedDocuments>()

function namedSource(meta: ReturnType<typeof readNamedModuleMeta>, settings: NamedSettings, variables: Record<string, string>,
  bodies: Map<string, ReturnType<typeof readNamedRuleBody>>): Record<string, unknown> {
  const source = { ...meta.source }
  if (settings.rules.size || meta.declaredKeys.includes('rules')) source.rules = Array.from(settings.rules, ([id, { order: _order, ...fields }]) => ({
    ...bodies.get(id)!.content, ...fields,
  }))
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
  if (Object.keys(variables).length || meta.declaredKeys.includes('variables')) source.variables = variables
  if (!settings.variablesEnabled || meta.declaredKeys.includes('variablesEnabled')) source.variablesEnabled = settings.variablesEnabled
  return source
}

function readNamedDefinition(directory: string, validateRules: boolean): ModuleDefinitionSnapshot {
  const meta = readNamedModuleMeta(directory)
  if (!meta.manifest) return snapshotFromText(meta.dir, readDefinitionText(meta.dir).text)
  const settings = readNamedRuleSettings(meta.dir)
  const variables = readNamedVariables(meta.dir)
  const bodies = new Map(Array.from(settings.rules.keys(), id => [id, readNamedRuleBody(meta.dir, id)]))
  const source = namedSource(meta, settings, variables.value, bodies)
  const context = ruleContext(meta.revision, settings.revision, variables.revision)
  let members = 0n
  for (const [id, body] of bodies) members ^= ruleMember(id, body.revision)
  const generation = moduleGeneration(context, members)
  const snapshot = snapshotFromDocument(meta.dir, undefined, new Document(source) as ReturnType<typeof parseDocument>, source, {},
    { generation, declaredKeys: Object.keys(source) }, validateRules)
  snapshot.revisions.settings = settings.revision
  snapshot.revisions.rules = Object.fromEntries(Array.from(bodies, ([id, body]) => [id, body.revision]))
  const summary = { context, members, rules: { ...snapshot.revisions.rules } }
  if (!ruleSummaries.has(meta.dir) && ruleSummaries.size >= 32) ruleSummaries.delete(ruleSummaries.keys().next().value!)
  ruleSummaries.set(meta.dir, summary)
  namedDocuments.set(snapshot, { summary: { ...summary }, settings, variables, bodies })
  return snapshot
}

/** 编辑读取当前具名文件；完整语义编译属于装配和主动保存。 */
export function loadModuleDefinition(directory: string): ModuleDefinitionSnapshot {
  return readNamedDefinition(directory, false)
}

export function loadValidatedModuleDefinition(directory: string): ModuleDefinitionSnapshot {
  return readNamedDefinition(directory, true)
}

type RuntimeDelta = {
  id: string
  rule: RuleDefinition
  previousRuleRevision: string
  ruleRevision: string
  context: string
  dependencies: ReadonlyMap<string, string | undefined>
}
const runtimeDeltas = new Map<string, Map<string, RuntimeDelta> | undefined>()

export function updateNamedRuleGeneration(dir: string, manifest: string, settings: string, variables: string,
  edit: Omit<RuntimeDelta, 'context'>, write: () => void, deferred: boolean): string {
  const context = ruleContext(manifest, settings, variables)
  let summary = ruleSummaries.get(dir)
  if (summary?.context !== context || summary.rules[edit.id] !== edit.previousRuleRevision) {
    readNamedDefinition(dir, false)
    summary = ruleSummaries.get(dir)!
  }
  write()
  summary.members ^= ruleMember(edit.id, edit.previousRuleRevision) ^ ruleMember(edit.id, edit.ruleRevision)
  summary.rules[edit.id] = edit.ruleRevision
  if (!deferred) return moduleGeneration(context, summary.members)
  const delta = { ...edit, context }
  let edits = runtimeDeltas.has(dir) ? runtimeDeltas.get(dir) : new Map<string, RuntimeDelta>()
  if (edits) {
    const prior = edits.get(delta.id)
    edits.delete(delta.id)
    edits.set(delta.id, prior?.ruleRevision === delta.previousRuleRevision ? { ...delta, previousRuleRevision: prior.previousRuleRevision } : delta)
    if (edits.size > 32) edits = undefined
  }
  if (runtimeDeltas.size >= 32 && !runtimeDeltas.has(dir)) runtimeDeltas.delete(runtimeDeltas.keys().next().value!)
  runtimeDeltas.set(dir, edits)
  return moduleGeneration(context, summary.members)
}

type RuntimeDefinition = Omit<ModuleDefinitionSnapshot, 'doc' | 'text'>
export function createModuleRuntimeSnapshotReader() {
  const snapshots = new Map<string, { snapshot: RuntimeDefinition; summary: RuleSummary | undefined }>()
  return {
    read(directory: string, options: { fresh?: boolean } = {}): RuntimeDefinition {
      const dir = canonicalDirectory(directory)
      const stored = snapshots.get(dir)
      const recent = runtimeDeltas.get(dir)
      if (options.fresh === false && stored && (!runtimeDeltas.has(dir) || recent)) {
        const previous = stored.snapshot
        const edits = [...(recent?.values() ?? [])].filter(edit => previous.revisions.rules[edit.id] !== edit.ruleRevision)
        if (!edits.length) return previous
        if (edits.every(edit => previous.revisions.rules[edit.id] === edit.previousRuleRevision
          && stored.summary?.context === edit.context
          && [...edit.dependencies].every(([file, revision]) => templateDependencyRevision(file) === revision))) {
          const byId = new Map(edits.map(edit => [edit.id, edit]))
          const replace = (rule: RuleDefinition) => byId.get(rule.id)?.rule ?? rule
          const rules = previous.rules.map(replace)
          const revisions = { ...previous.revisions, rules: { ...previous.revisions.rules, ...Object.fromEntries(edits.map(edit => [edit.id, edit.ruleRevision])) } }
          const summary = stored.summary!
          let members = summary.members
          for (const edit of edits) members ^= ruleMember(edit.id, edit.previousRuleRevision) ^ ruleMember(edit.id, edit.ruleRevision)
          const next = { ...previous, rules, revisions, revision: moduleGeneration(summary.context, members),
            source: { ...previous.source, rules: (previous.source.rules as RuleDefinition[]).map(replace) } }
          snapshots.set(dir, { snapshot: next, summary: { ...summary, members } })
          runtimeDeltas.delete(dir)
          return next
        }
      }
      const next = loadValidatedModuleDefinition(dir)
      snapshots.set(dir, { snapshot: next, summary: namedDocuments.get(next)?.summary })
      runtimeDeltas.delete(dir)
      return next
    },
    retain(directories: readonly string[]) {
      const current = new Set(directories)
      for (const dir of snapshots.keys()) if (!current.has(dir)) snapshots.delete(dir)
    },
    dispose() { snapshots.clear() },
  }
}

export function readModuleDeclaredKeys(directory: string): Set<string> {
  return new Set(readNamedModuleMeta(directory).declaredKeys)
}

export function readModuleVariableMembers(directory: string) {
  const meta = readNamedModuleMeta(directory)
  if (!meta.manifest) return loadModuleDefinition(meta.dir)
  const settings = readNamedRuleSettings(meta.dir)
  const variables = readNamedVariables(meta.dir)
  return { variables: variables.value, variablesEnabled: settings.variablesEnabled,
    revisions: { variables: variables.revision, settings: settings.revision } }
}

export function assertModuleDefinitionFormat(directory: string, _writing = false): void {
  readNamedModuleMeta(directory)
}

export function readRulesDir(directory: string) {
  const snapshot = loadModuleDefinition(directory)
  const { contents, settings, variables, variablesEnabled, revisions } = projectedSnapshot(snapshot)
  const result = structuredClone({ contents, settings, variables, variablesEnabled, revisions })
  result.contents.sort((a,b) => result.settings[a.id]!.order - result.settings[b.id]!.order)
  return result
}

export function ensureModuleSlices(directory: string, _options: { writable?: boolean; force?: boolean; takeOwnership?: boolean } = {}): ModuleDefinitionSnapshot {
  return loadModuleDefinition(directory)
}

function mergeRuleComments(target: { comment?: string | null; commentBefore?: string | null }, source: typeof target): void {
  for (const key of ['commentBefore', 'comment'] as const) {
    if (source[key] && !target[key]?.includes(source[key])) {
      target[key] = target[key] ? target[key] + '\n' + source[key] : source[key]
    }
  }
}

function copyRuleComments(target: unknown, source: unknown): void {
  if (!isNode(target) || !isNode(source)) return
  mergeRuleComments(target, source)
  if (isMap(target) && isMap(source)) {
    for (const pair of source.items) {
      const key = String(pair.key)
      copyRuleComments(target.items.find(item => String(item.key) === key)?.key, pair.key)
      copyRuleComments(target.get(key, true), pair.value)
    }
  } else if (isSeq(target) && isSeq(source)) {
    source.items.forEach((item, index) => copyRuleComments(target.items[index], item))
  }
}

/** 从保留的来源 AST 投影具名正文，保留仍能表达当前定义的别名。 */
export function readModuleDefinitionExport(directory: string): {text: string; revision: string} {
  const meta = readNamedModuleMeta(directory)
  const snapshot = loadValidatedModuleDefinition(meta.dir)
  if (!meta.manifest) return { text: snapshot.text, revision: snapshot.revision }
  const base = parseLocal(readModuleLocalObject(meta.dir, meta.manifest.exportBase))
  reconcileYaml(base, base.contents, base.toJS(), snapshot.source)
  expandRuleAliases(base, snapshot.source)
  const rules = base.get('rules', true)
  const bodies = namedDocuments.get(snapshot)!.bodies
  if (isSeq(rules)) for (const rule of rules.items) {
    if (!isMap(rule)) continue
    const doc = bodies.get(String(rule.get('id')))?.doc
    if (!doc) continue
    copyRuleComments(rule, doc.contents)
    mergeRuleComments(rule, doc)
  }
  const text = serializeWithoutSharedAlias(base, snapshot.source, '导出会改变 YAML 共享引用')
  return { text, revision: snapshot.revision }
}

export function exportModuleDefinitionText(directory: string): string {
  return readModuleDefinitionExport(directory).text
}

function reconcileYaml(doc: ModuleDefinitionSnapshot['doc'], node: unknown, before: unknown, after: unknown): unknown {
  if (isDeepStrictEqual(before, after)) return node
  if (isMap(node) && record(before) && record(after)) {
    for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) node.delete(key)
    for (const [key, child] of Object.entries(after)) node.set(key, reconcileYaml(doc, node.get(key, true), before[key], child))
    return node
  }
  if (isSeq(node) && Array.isArray(before) && Array.isArray(after)) {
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

export function commitModuleDefinition(snapshot: ModuleDefinitionSnapshot, next: string | ModuleDefinitionSnapshot['doc'],
  prepared?: ModuleDefinitionSnapshot, renamed: ReadonlyMap<string, string> = new Map()): ModuleDefinitionSnapshot {
  const text = typeof next === 'string' ? next : next.toString()
  const candidate = prepared?.dir === snapshot.dir && prepared.text === text ? prepared : snapshotFromText(snapshot.dir, text)
  const projected = projectedSnapshot(candidate)
  const current = loadModuleDefinition(snapshot.dir)
  if (current.revision !== snapshot.revision) throw sourceConflict()
  if (isDeepStrictEqual(candidate.source, current.source)) return current
  const documents = namedDocuments.get(current)!
  const manifest = readNamedModuleManifest(current.dir)!
  if (manifest.hasSourceAliases) {
    const base = parseLocal(readModuleLocalObject(current.dir, manifest.exportBase))
    reconcileYaml(base, base.contents, base.toJS(), candidate.source)
    serializeWithoutSharedAlias(base, candidate.source, '保存会改变 YAML 共享引用')
  }

  const states = { ...projected.settings }
  const ids = projected.contents.map(body => body.id)
  const currentIds = [...documents.settings.rules.keys()]
  const fileKey = (id: string) => process.platform === 'win32' ? id.toLowerCase() : id
  const existingIds = new Set(currentIds.map(fileKey))
  const oldState = documents.settings.value as { rules: Record<string, Record<string, unknown>> }
  const stateValue = { ...oldState, rules: Object.fromEntries(ids.map(id => {
    const { order: _order, enabled: _enabled, group: _group, groupScope: _scope, exclusive: _exclusive, ...unknown }
      = oldState.rules[renamed.get(id) ?? id] ?? {}
    return [id, { ...unknown, ...states[id] }]
  })), variablesEnabled: projected.variablesEnabled }
  const updates = new Map<string, string>()
  for (const body of projected.contents) {
    const original = documents.bodies.get(renamed.get(body.id) ?? body.id)
    if (!documents.bodies.has(body.id) && !existingIds.has(fileKey(body.id))
      && lstatSync(join(current.dir, RULES_DIR, body.id + '.yml'), { throwIfNoEntry: false })) {
      throw new ModuleWriteError(body.id + '.yml 已存在且不属于当前规则，未覆盖', 409, 'rules-conflict')
    }
    if (!original || !isDeepStrictEqual(original.content, body)) {
      updates.set(body.id + '.yml', original ? reconcileNamedRuleDocument(original.doc, body) : yaml(body))
    }
  }
  if (!isDeepStrictEqual(documents.variables.value, projected.variables)) {
    updates.set(RULES_VARIABLES_FILE, reconcileNamedRuleDocument(documents.variables.doc, projected.variables))
  }
  if (!isDeepStrictEqual(ids, currentIds) || !isDeepStrictEqual(Object.fromEntries(documents.settings.rules), states)
    || documents.settings.variablesEnabled !== projected.variablesEnabled) {
    const doc = documents.settings.doc.clone()
    reconcileYaml(doc, doc.contents, doc.toJS(), stateValue)
    const rules = doc.get('rules', true)
    if (isMap(rules)) {
      const byId = new Map(rules.items.map(item => [String(item.key), item]))
      rules.items = ids.map(id => byId.get(id)!)
    }
    updates.set(RULES_SETTINGS_FILE, serializeWithoutSharedAlias(doc, stateValue, '保存会改变 YAML 共享引用'))
  }

  const inputDoc = parseLocal(readModuleLocalObject(current.dir, manifest.inputs))
  const nextInputs = namedInputs(candidate.source)
  const declaredKeys = Object.keys(candidate.source)
  const inputsText = !isDeepStrictEqual(inputDoc.toJS(), nextInputs) ? reconcileNamedRuleDocument(inputDoc, nextInputs) : undefined
  const writeManifest = inputsText !== undefined || !isDeepStrictEqual(new Set(declaredKeys), new Set(manifest.declaredKeys))
  const names = new Set(ids)
  const removed = currentIds.filter(id => !names.has(id))
  const apply = (dir: string) => {
    for (const id of removed) removeNamedRuleFile(dir, id + '.yml')
    for (const [name, content] of updates) writeNamedRuleFile(dir, name, content)
    if (writeManifest) {
      const inputs = inputsText === undefined ? manifest.inputs : writeModuleLocalObject(dir, inputsText)
      const { moduleId, exportBase, hasSourceAliases, aliasRuleIds } = manifest
      publishNamedModuleManifest(dir, { moduleId, exportBase, inputs, declaredKeys, hasSourceAliases, aliasRuleIds })
    }
  }
  const verify = () => {
    if (loadModuleDefinition(snapshot.dir).revision !== snapshot.revision) throw sourceConflict()
    projectedSnapshot(candidate)
  }
  const root = dirname(current.dir), id = basename(current.dir)
  if (removed.length || updates.size + Number(writeManifest) > 1) {
    const expectedVersion = directoryVersionOf(current.dir)
    const outcome = installModuleDirectory({ root, id, expectedVersion, beforeCommit: verify, build: dir => {
      assertModuleTree(current.dir)
      cpSync(current.dir, dir, { recursive: true, preserveTimestamps: true })
      apply(dir)
    } })
    if (outcome.state === 'conflict') throw sourceConflict()
    if (outcome.state === 'recovery-required') throw new ModuleWriteError('模块保存恢复失败，原目录保留在 ' + outcome.backupPath, 500)
  } else withModuleLock(root, id, () => { verify(); apply(current.dir) })
  return loadModuleDefinition(current.dir)
}

/**
 * 模块文件读-改-写（parseDocument 保留注释与未知键；mutate 内 setIn/deleteIn）。
 *
 * `owns` 必填：调用方声明这次编辑**拥有**哪些顶层键，其余键必须逐字不变（见 `SHARED_ALIAS_CODE`）。
 */
export function withModuleDefinition(
  directory: string,
  mutate: (doc: ReturnType<typeof parseDocument>, source: Record<string, unknown>) => void,
  options: { owns: readonly string[] },
): ModuleDefinitionSnapshot {
  const snapshot = ensureModuleSlices(directory)
  const before = snapshot.doc.toJS()
  mutate(snapshot.doc, snapshot.source)
  assertUnownedUnchanged(before, snapshot.doc, options.owns, 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
  return commitModuleDefinition(snapshot, snapshot.doc)
}
