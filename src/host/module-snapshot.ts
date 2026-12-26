import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { isMap, isScalar, parseDocument, visit } from 'yaml'
import type { RuleContent, RuleDefinition, RuleRevisions, RuleSettings } from '../shared/rules.ts'
import { RULE_SETTING_KEYS } from '../shared/rules.ts'
import { packageModulesDir } from './module-dirs.ts'
import { assertModuleId, assertNoModuleLinks } from './module-install.ts'
import { assertPlain, canonicalDirectory, ModuleWriteError, namedRuleFileStamp, namedRulesDirectory, readNamedRuleBytes, record, revisionOf, rulesConflict } from './module-write.ts'
import { MODULE_DEFINITION_FILE, RULES_DIR, RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import {
  assertCanonicalRuleSource, assertRuleFileId, assertVariableValues, nextModuleConfigSequence, normalizeVariableGroup,
  projection, projectionRevisions, ruleValueRevision as digest, ruleWithSettings, withoutRuleSettings,
  type ModuleDefinitionValidationOptions, type Projection,
} from './module-projection.ts'
import { reconstructModuleDocument } from './module-yaml.ts'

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

export function templateDependencyRevision(file: string): string | undefined {
  assertNoModuleLinks(file)
  try { return revisionOf(readFileSync(file)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

interface SnapshotInfo {
  projected: Projection
  dependencies: Map<string, string | undefined>
  files?: NamedDocuments
}
const snapshots = new WeakMap<ModuleDefinitionSnapshot, SnapshotInfo>()

export function snapshotInfo(snapshot: ModuleDefinitionSnapshot): SnapshotInfo {
  const info = snapshots.get(snapshot)
  if (!info) throw new ModuleWriteError('无效的模块快照')
  return info
}

export function recordDependency(dependencies: Map<string, string | undefined>, file: string, revision: string | undefined): void {
  if (dependencies.has(file) && dependencies.get(file) !== revision) throw sourceConflict()
  dependencies.set(file, revision)
}

export function verifyDependencies({ dependencies }: SnapshotInfo): void {
  for (const [file, revision] of dependencies) {
    if (templateDependencyRevision(file) !== revision) throw sourceConflict()
  }
}

export function parseDefinition(text: string, prefix = '模块 YAML 无法解析：') {
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length > 0) throw new ModuleWriteError(prefix + doc.errors[0]!.message)
  return doc
}

function parseSettingsDocument(text: string) {
  const doc = parseDocument(text, { logLevel: 'silent', uniqueKeys: false })
  if (doc.errors.length) throw new ModuleWriteError(doc.errors[0]!.message)
  visit(doc, {
    Map(_, map) {
      const keys = new Set<unknown>()
      for (const pair of map.items) {
        const key = isScalar(pair.key) ? pair.key.value : pair.key
        if (keys.has(key)) throw new ModuleWriteError('设置映射存在重复键')
        keys.add(key)
      }
    },
  })
  return doc
}

export function projectSource(dir: string, source: unknown, validation: ModuleDefinitionValidationOptions = {}, validateRules = true) {
  assertCanonicalRuleSource(source)
  if (source.id !== undefined && source.id !== basename(dir)) throw new ModuleWriteError('模块定义身份不匹配')
  readModuleLayerSettings(source)
  const dependencies = new Map<string, string | undefined>()
  const projected = projection(source, dir, validation, file => {
    recordDependency(dependencies, file, templateDependencyRevision(file))
  }, validateRules)
  const info = { projected, dependencies }
  verifyDependencies(info)
  return { info, source }
}

type DefinitionInput = { dir: string; source: unknown } & (
  | { doc: ModuleDefinitionSnapshot['doc']; text: string }
  | { files: NamedDocuments }
)

function createSnapshot(input: DefinitionInput, validateRules: boolean, validation: ModuleDefinitionValidationOptions = {}): ModuleDefinitionSnapshot {
  const { dir } = input
  const { info, source } = projectSource(dir, input.source, validation, validateRules)
  const { projected } = info
  const configOrder = Object.fromEntries(Object.entries(projected.settings).map(([id, settings]) => [id, settings.order]))
  const rules = projected.contents.map(content => ruleWithSettings(content, projected.settings[content.id]!))
    .sort((left, right) => configOrder[left.id]! - configOrder[right.id]!)
  let combined: Pick<ModuleDefinitionSnapshot, 'doc' | 'text'> | undefined
  const definition = () => 'files' in input ? combined ??= reconstructModuleDocument(input.files, source) : input
  const snapshot = {
    dir, source, rules, configOrder,
    get doc() { return definition().doc },
    get text() { return definition().text },
    variables: projected.variables,
    variablesEnabled: projected.variablesEnabled,
    variableGroup: projected.variableGroup,
    ...('files' in input ? namedVersions(dir, input.files) : {
      file: join(dir, MODULE_DEFINITION_FILE), revision: revisionOf(input.text), revisions: projectionRevisions(projected),
    }),
  }
  snapshots.set(snapshot, { ...info, files: 'files' in input ? input.files : undefined })
  return snapshot
}

export function validateModuleDefinitionDocument(directory: string, doc: ModuleDefinitionSnapshot['doc'], text = doc.toString(), options: ModuleDefinitionValidationOptions = {}): ModuleDefinitionSnapshot {
  return createSnapshot({ dir: directory, doc, text, source: doc.toJS() }, true, options)
}

export function readDefinitionText(directory: string): { dir: string; text: string } {
  let dir: string
  try { dir = canonicalDirectory(directory); assertModuleId(basename(dir)); assertPlain(join(dir, MODULE_DEFINITION_FILE)) }
  catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error)) }
  const bytes = readFileSync(join(dir, MODULE_DEFINITION_FILE))
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return { dir, text }
}

export const sourceConflict = (): ModuleWriteError => rulesConflict('写入前模块再次变化，请重新读取')
function assertSource(snapshot: ModuleDefinitionSnapshot): void {
  assertPlain(snapshot.file)
  if (revisionOf(readFileSync(snapshot.file)) !== snapshot.revision) throw sourceConflict()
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

export type NamedYaml = { doc: ReturnType<typeof parseDocument>; value: unknown; textRevision: string }
function readNamedYaml(rules: string, file: string, previous?: NamedYaml): NamedYaml {
  try {
    const bytes = readNamedRuleBytes(rules, file)
    const textRevision = revisionOf(bytes)
    if (previous?.textRevision === textRevision) return previous
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const doc = file === RULES_SETTINGS_FILE ? parseSettingsDocument(text) : parseDefinition(text, '')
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
  return rememberSettings(dir, stamp, yaml)
}

function rememberSettings(dir: string, stamp: string, yaml: NamedYaml): NamedSettings {
  const settings = parseNamedSettings(yaml, basename(dir))
  if (!settingsCache.has(dir) && settingsCache.size >= 32) settingsCache.delete(settingsCache.keys().next().value!)
  settingsCache.set(dir, { stamp, settings })
  return settings
}

export function confirmWrittenSettings(dir: string, yaml: NamedYaml): NamedSettings {
  const stamp = namedRuleFileStamp(dir, RULES_SETTINGS_FILE)
  if (revisionOf(readNamedRuleBytes(namedRulesDirectory(dir), RULES_SETTINGS_FILE)) !== yaml.textRevision) throw sourceConflict()
  return rememberSettings(dir, stamp, yaml)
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

export function validateRulesBackup(backup: string, dir: string): void {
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
  variables: NamedVariables, bodyRevision: (id: string) => string): string {
  return digest([settings.textRevision, variables.textRevision, Array.from(settings.rules.keys(), bodyRevision)])
}

export type NamedDocuments = { settings: NamedSettings; variables: NamedVariables; bodies: Map<string, NamedBody> }

function namedVersions(dir: string, { settings, variables, bodies }: NamedDocuments) {
  return {
    file: join(dir, RULES_DIR, RULES_SETTINGS_FILE),
    revision: namedDefinitionRevision(settings, variables, id => bodies.get(id)!.textRevision),
    revisions: {
      settings: settings.revision, variables: variables.revision,
      rules: Object.fromEntries(Array.from(bodies, ([id, body]) => [id, body.revision])),
    },
  }
}

function namedSource(settings: NamedSettings, variables: Record<string, string>, bodies: Map<string, NamedBody>): Record<string, unknown> {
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

function namedSnapshot(dir: string, files: NamedDocuments, validateRules: boolean) {
  const source = namedSource(files.settings, files.variables.value, files.bodies)
  return createSnapshot({ dir, source, files }, validateRules)
}

export function readNamedDefinition(meta: ReturnType<typeof readNamedModuleMeta>, validateRules: boolean, previous?: ModuleDefinitionSnapshot): ModuleDefinitionSnapshot {
  const settings = meta.settings
  if (!settings) return createSnapshot(meta, validateRules)
  const previousDocuments = previous?.dir === meta.dir ? snapshots.get(previous)?.files : undefined
  const variables = readNamedVariables(meta.dir, previousDocuments?.variables)
  const rulesDir = namedRulesDirectory(meta.dir)
  const bodies = new Map(Array.from(settings.rules.keys(), id => [id, readNamedRuleBody(rulesDir, id, previousDocuments?.bodies.get(id))]))
  return namedSnapshot(meta.dir, { settings, variables, bodies }, validateRules)
}

const READ_SLICE_MS = 8

function ruleDirectoryStamp(dir: string): string {
  assertNoModuleLinks(dir)
  const stat = lstatSync(namedRulesDirectory(dir), { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.ctimeNs}:${stat.mtimeNs}`
}

export async function readWorkbenchDefinitions(directories: readonly string[]): Promise<ModuleDefinitionSnapshot[]> {
  const snapshots: ModuleDefinitionSnapshot[] = []
  const stamps = new Map<string, string>()
  let deadline = performance.now() + READ_SLICE_MS
  for (const directory of directories) {
    const meta = readNamedModuleMeta(directory, true)
    const { dir, settings } = meta
    if (!settings) {
      snapshots.push(createSnapshot(meta, false))
      continue
    }
    const stamp = ruleDirectoryStamp(dir)
    stamps.set(dir, stamp)
    const rules = namedRulesDirectory(dir)
    const bodies = new Map<string, NamedBody>()
    for (const id of settings.rules.keys()) {
      if (performance.now() >= deadline) {
        await yieldToHost()
        if (ruleDirectoryStamp(dir) !== stamp) throw sourceConflict()
        deadline = performance.now() + READ_SLICE_MS
      }
      bodies.set(id, readNamedRuleBody(rules, id))
    }
    snapshots.push(namedSnapshot(dir, { settings, bodies, variables: readNamedVariables(dir) }, false))
  }
  for (const [dir, stamp] of stamps) if (ruleDirectoryStamp(dir) !== stamp) throw sourceConflict()
  return snapshots
}

export function loadModuleDefinition(directory: string, previous?: ModuleDefinitionSnapshot): ModuleDefinitionSnapshot {
  return readNamedDefinition(readNamedModuleMeta(directory, previous !== undefined), false, previous)
}

export function loadValidatedModuleDefinition(directory: string): ModuleDefinitionSnapshot {
  return readNamedDefinition(readNamedModuleMeta(directory), true)
}

export function readModuleDeclaredKeys(directory: string): Set<string> {
  return new Set(readNamedModuleMeta(directory).declaredKeys)
}

export function readModuleVariableMembers(directory: string) {
  const meta = readNamedModuleMeta(directory)
  const settings = meta.settings
  if (!settings) return createSnapshot(meta, false)
  const variables = readNamedVariables(meta.dir)
  return { variables: variables.value, variablesEnabled: settings.variablesEnabled, variableGroup: settings.variableGroup,
    revisions: { variables: variables.revision, settings: settings.revision } }
}

export function assertModuleDefinitionFormat(directory: string): void {
  readNamedModuleMeta(directory)
}

export function assertModuleDefinitionCurrent(snapshot: ModuleDefinitionSnapshot): void {
  assertNoModuleLinks(snapshot.dir)
  const info = snapshotInfo(snapshot)
  verifyDependencies(info)
  const { files } = info
  if (!files) return assertSource(snapshot)
  const rules = namedRulesDirectory(snapshot.dir)
  const check = (name: string, previous: NamedYaml) => {
    if (revisionOf(readNamedRuleBytes(rules, name)) !== previous.textRevision) throw sourceConflict()
  }
  check(RULES_SETTINGS_FILE, files.settings)
  check(RULES_VARIABLES_FILE, files.variables)
  for (const [id, body] of files.bodies) check(id + '.yml', body)
}
