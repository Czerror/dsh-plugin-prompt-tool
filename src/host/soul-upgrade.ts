import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml'
import type { Document, YAMLSeq } from 'yaml'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { assertModuleDirectory, modulePathExists } from './module-install.ts'
import { packageModulesDir, userModulesDir } from './module-dirs.ts'
import { serializeWithoutSharedAlias, revisionOf } from './module-write.ts'
import { readModuleDefinitionExport } from './module-slices.ts'
import { expandModuleSource, exportModulePackage } from './module-package.ts'
import type { AssetFile } from '../shared/asset-transfer.ts'
import { byLegacy, parseCapabilities } from '../shared/capabilities/catalog.ts'
import type { ModuleSpec } from './module-spec.ts'
import { decodeAssetFile } from './import-source.ts'
import { isDeepStrictEqual } from 'node:util'

const ASSET_BASELINES: Record<string, readonly string[]> = {
  'assets/manifest.yml': [
    '8495d82540f34bc82e45b1f9d5b7d5e9d8c1a83e7a13b0c65fba6b89edaeb5e5',
    '0f6ff75d2837be778948a5f0e8ff2e3d4bcbf60e3031214b1694984e19dcfda1',
  ],
  'assets/tools.md': [
    'a29dc8bd2c914c253c818c42310062996860f75a5835ea39b7329ea556225c9b',
    '154eece766220f1c4bfdbc1b7d0c136e4abc0f47ff8c07b9f35a50e462be7705',
    'ef3eff09e1673b6e2cdc5ffe15e02337abc7d3d8ec17ea314a1711426c9aa899',
    '22acf59ef81d3eae413b3885d61b095c125fae629d339f131a1e41bf0074bb71',
    '9ee7bfcbba11153c2afc0da55815e087007cd6a047503c8705582da3b3873095',
    '88f2f18d6f87777f2e8fc850b5938d063f68f5d9730066f62221ba2aa4cba557',
    'c9da1ae9570967063fb23ee9c381adf42dd22f71e558f9b7341e5db2f370ed0d',
    '96af6e2ed3e77fc1ac0753f2b280ac041ab9d76f87d7e24a5cb4c8cae0825493',
  ],
  'assets/ledger.md': [
    'e70ff7df5b77ec6621df18521f0434e42e00959df8ebdb7ebc8314933ea7e14f',
    '4ba3d9b2bf891d241c6e5feb20280aef9f60f08dc348131f3098425ecf643f38',
    '61ba3a7e5254fce4531c0c57fae43105ecea44407c3818a4d2221700999c6928',
    'd386102c931a553e1c4d7e5516a8b0901ce560da66501c67c5f7b6daffb6084c',
    '3ba3829f1319f325bb3d0771729ed9b35af851c6d752e1b452211d3942427e15',
    '302d24db99f919353025150f680127f84522699a3e3506979fc007903d00c80e',
  ],
  'assets/templates/agents-template.md': ['38dacbfd2987639cb8785c31c4a8ecaa7143506c311f7420fd3cb045de5ee762'],
  'assets/reference/ECHO-权威口径.md': ['3e35d8a2ebd8810b940fc23ac4920f89f6115de76583500c98deb2073c47edd1'],
}

const RULE_BASELINES: Record<string, readonly string[]> = {
  'soul-ledger-open': ['5b3bee71000cc9307deb1fea0ef8c648f7c60a7f940772b4ef8a3f8389bf5d76'],
  'soul-check': [
    'ff78b71445ac0efc05aa3ff8cd1f68c4463dc6d9b74ec8b1f5e584a9f309c298',
    '622f1301257f3588c2165abbd10f772daa81da5b5e81ebca4c0f9fd1a5bac430',
  ],
}
const RULE_IDS = Object.keys(RULE_BASELINES)
const VARIABLE_IDS = ['ledger_open', 'ledger_seq']
const BASELINE = `rules:
  - id: soul-check
    name: 检查失败处置
    enabled: true
    layer: system-section
    if: { manifest: { ok: false } }
    then:
      - id: inject
        kind: inject-text
        config:
          id: soul-check
          layer: system-section
          strategy: static
          order: 247
          text: |-
            清单检查当前有未通过项（由引擎按装配事实求值，不需要手写变量）：
            先 module_manifest（moduleId: soul）action=check 看全部明细，
            再说清是哪一条、证据是什么、下一步改哪个文件或哪条规则；
            修完要重新 check，不要用「已修复」代替重新检查，也不要把失败项藏进总结。
  - id: soul-ledger-open
    name: 未结账本提醒
    enabled: true
    layer: pre-step
    if: { variable: { key: ledger_open, op: gt, value: '0' } }
    then:
      - id: inject
        kind: inject-text
        config:
          id: soul-ledger-open
          layer: pre-step
          strategy: static
          position: before-all
          order: 126
          role: user
          text: |-
            账本还有未结事项：回复里逐条收口，或说清为什么先放着。
            先用 soul_ledger（moduleId: soul，action: list）核对原始未结记录；
            需要追加时用 soul_ledger（moduleId: soul，action: append，type: fact/shelved/gain/loss/persona/container 之一，概要: 一句话，ref: 出处），
            作者和时间由宿主提供，promise 只允许最后 lead 署名的主导会话；lead 需用户指定并经审批。
            只往后加，不改旧行；收口后把 ledger_open 减到 0。
`

export async function readSoulUpgradePreview(moduleDir: string) {
  const directory = assertModuleDirectory(userModulesDir(), basename(moduleDir))
  if (directory !== moduleDir && directory.replaceAll('\\', '/') !== moduleDir.replaceAll('\\', '/')) throw new Error('Soul升级目标不在当前用户模块根')
  const { text: source, revision } = readModuleDefinitionExport(directory)
  if (Buffer.byteLength(source) > 1024 * 1024) throw new Error('Soul升级模块定义无效或超限')
  const value = parseDocument(source)
  if (value.errors.length) throw new Error('Soul升级YAML无效')
  const rules = value.get('rules')
  if (!isSeq(rules) || !RULE_IDS.every(id => rules.items.some(rule => isMap(rule) && rule.get('id') === id))) return { status: 'not-applicable' as const }
  const seed = readFileSync(join(packageModulesDir(), 'soul/module.yml'), 'utf8')
  const preview = previewSoulUpgrade(source, BASELINE, seed, modulePathExists(join(directory, 'data/SELF.src.md')))
  const result = { ...preview, expectedRevision: revision, files: [] as AssetFile[],
    apply: '真实用户使用 /prompt-tool upgrade {"moduleId":"目标模块","action":"preview"} 审阅；确认时action=confirm并原样带回expectedRevision、expectedSourceDigest、expectedPreviewRevision。保留私有资产并重建；升级不改变共享记忆授权，不自动更新用户副本。' }
  if (!preview.candidate) return result
  const exported = await exportModulePackage(userModulesDir(), { id: basename(moduleDir), mode: 'zip' })
  const files = await expandModuleSource([{ path: 'soul.zip', content: exported.content, encoding: 'base64' }])
  const current = await exportModulePackage(userModulesDir(), { id: basename(moduleDir), mode: 'zip', preview: true })
  if (current.revision !== exported.revision) throw new Error('Soul升级资产已变化，请重新预览')
  if (readModuleDefinitionExport(directory).revision !== revision) throw new Error('Soul升级定义已变化，请重新预览')
  result.files = files.map(file => file.path === 'module.yml' ? { path: file.path, content: preview.candidate! } : file)
  for (const path of ['assets/retrieval-synonyms.json', ...Object.keys(ASSET_BASELINES)]) {
    const content = readFileSync(join(packageModulesDir(), 'soul', path), 'utf8')
    const index = result.files.findIndex(file => file.path === path)
    const before = index < 0 ? null : decodeAssetFile(result.files[index]!).toString('utf8')
    const normalized = (text: string) => text.replaceAll('\r\n', '\n')
    if (before !== null && normalized(before) === normalized(content)) continue
    if (before !== null && !ASSET_BASELINES[path]?.includes(revisionOf(normalized(before)))) {
      result.conflicts.push(`${path}: 用户已修改资产，请先审阅并解决差异`)
      continue
    }
    if (index < 0) result.files.push({ path, content })
    else result.files[index] = { path, content }
    result.changes.push({ id: path, before, after: content })
  }
  if (result.conflicts.length) return { ...result, status: 'conflict' as const, candidate: null, files: [] }
  return result
}
type Rule = Record<string, unknown>
function knownShape(value: unknown, shape: unknown): unknown {
  if (Array.isArray(shape)) return Array.isArray(value) ? value.map((item, i) => knownShape(item, shape[i])) : value
  if (shape && typeof shape === 'object' && value && typeof value === 'object') return Object.fromEntries(Object.keys(shape).map(key => [key, knownShape((value as Rule)[key], (shape as Rule)[key])]))
  return value
}
function mergeValue(current: unknown, old: unknown, fresh: unknown): unknown {
  if (Array.isArray(fresh)) return fresh.map((item, index) => mergeValue(Array.isArray(current) ? current[index] : undefined, Array.isArray(old) ? old[index] : undefined, item))
  if (fresh && typeof fresh === 'object') {
    const result: Rule = current && typeof current === 'object' && !Array.isArray(current) ? structuredClone(current as Rule) : {}
    for (const key of Object.keys(old && typeof old === 'object' ? old : {})) if (!(key in fresh) && !['enabled', 'order'].includes(key)) delete result[key]
    for (const [key, value] of Object.entries(fresh)) {
      if (['enabled', 'order'].includes(key) && key in result) continue
      result[key] = mergeValue(result[key], old && typeof old === 'object' ? (old as Rule)[key] : undefined, value)
    }
    return result
  }
  return fresh
}
function patchNode(document: Document, current: unknown, wanted: unknown): unknown {
  if (isAlias(current)) throw new Error('Soul升级目标含共享引用，请先解除相关引用')
  if (isMap(current) && wanted && typeof wanted === 'object' && !Array.isArray(wanted)) {
    for (const key of current.items.map(pair => String(pair.key))) if (!(key in wanted)) current.delete(key)
    for (const [key, value] of Object.entries(wanted)) current.set(key, patchNode(document, current.get(key, true), value))
    return current
  }
  if (isSeq(current) && Array.isArray(wanted)) {
    current.items = wanted.map((value, index) => patchNode(document, current.items[index], value)) as YAMLSeq['items']
    return current
  }
  if (isScalar(current) && (wanted === null || typeof wanted !== 'object')) { current.value = wanted; return current }
  const next = document.createNode(wanted)
  if (current && typeof current === 'object') for (const key of ['comment', 'commentBefore', 'spaceBefore'] as const) if (key in current) (next as unknown as Rule)[key] = (current as Rule)[key]
  return next
}
function normalizedBehavior(rule: Rule): Rule {
  const value = structuredClone(rule)
  delete value.enabled; delete value.order
  if (Array.isArray(value.then)) for (const action of value.then) {
    if (action && typeof action === 'object' && action.config && typeof action.config === 'object') delete action.config.order
  }
  return value
}
const behavior = (rule: Rule) => JSON.stringify(normalizedBehavior(rule))

function previewSoulUpgrade(source: string, baseline: string, newSeed: string, hasSkeleton: boolean) {
  const documents = [source, baseline, newSeed].map(text => {
    if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('Soul升级YAML超过1 MiB')
    const doc = parseDocument(text)
    if (doc.errors.length || !isMap(doc.contents)) throw new Error('Soul升级YAML无效')
    return doc
  })
  const [document, base, seed] = documents
  const expected = JSON.parse(JSON.stringify(document!.toJS())) as Rule & Pick<ModuleSpec, 'modules' | 'moduleConfigs' | 'capabilities'>
  const conflicts: string[] = []
  const changes: { id: string; before: unknown; after: unknown }[] = []
  const sourceRules = document!.get('rules'), baseRules = base!.get('rules'), seedRules = seed!.get('rules')
  if (!isSeq(sourceRules) || !isSeq(baseRules) || !isSeq(seedRules)) throw new Error('Soul升级YAML缺少rules数组')
  if (!hasSkeleton) {
    const id = 'soul-self'
    const current = sourceRules.items.find(rule => isMap(rule) && rule.get('id') === id)
    const fresh = seedRules.items.find(rule => isMap(rule) && rule.get('id') === id)
    const path = ['then', 0, 'config', 'text']
    if (isMap(current) && isMap(fresh) && !current.hasIn(path)) {
      const prior = fresh.clone()
      prior.deleteIn(path)
      const before = current.toJSON()
      if (isDeepStrictEqual(normalizedBehavior(before), normalizedBehavior(prior.toJSON()))) {
        current.setIn(path, fresh.getIn(path))
        const after = current.toJSON()
        ;(expected.rules as Rule[])[sourceRules.items.indexOf(current)] = after
        changes.push({ id, before, after })
      }
    }
  }
  for (const id of RULE_IDS) {
    const current = sourceRules.items.filter(rule => isMap(rule) && rule.get('id') === id)
    const old = baseRules.items.find(rule => isMap(rule) && rule.get('id') === id)
    const fresh = seedRules.items.find(rule => isMap(rule) && rule.get('id') === id)
    if (current.length !== 1 || !isMap(current[0]) || !isMap(old) || !isMap(fresh)) { conflicts.push(`${id}: 目标规则缺失或重复`); continue }
    const node = current[0], before = node.toJSON() as Rule
    const oldValue = old.toJSON() as Rule, freshValue = fresh.toJSON() as Rule
    const currentBehavior = behavior(knownShape(before, freshValue) as Rule)
    if (currentBehavior === behavior(freshValue)) continue
    const previousSeed = RULE_BASELINES[id]!.includes(revisionOf(currentBehavior))
    if (!previousSeed && behavior(knownShape(before, oldValue) as Rule) !== behavior(oldValue)) { conflicts.push(`${id}: 用户已修改规则行为`); continue }
    const after = mergeValue(before, previousSeed ? freshValue : oldValue, freshValue) as Rule
    ;(expected.rules as Rule[])[sourceRules.items.indexOf(node)] = after
    patchNode(document!, node, after)
    changes.push({ id, before, after })
  }
  const external = document!.toJS()
  external.rules = external.rules.filter((rule: Rule) => !RULE_IDS.includes(String(rule.id)))
  for (const id of VARIABLE_IDS) if (external.variables) delete external.variables[id]
  const consumers = JSON.stringify(external)
  for (const id of VARIABLE_IDS) {
    if (consumers.includes(id)) { conflicts.push(`${id}: 目标规则以外仍有引用`); continue }
    const variables = document!.get('variables')
    if (isMap(variables) && variables.has(id)) { changes.push({ id, before: (expected.variables as Rule)?.[id], after: null }); variables.delete(id); delete (expected.variables as Rule)[id] }
  }
  const defaults = parseCapabilities(seed!.toJS().capabilities)
  const declarations = parseCapabilities(expected.capabilities, expected.modules)
  for (const [capability, keys] of [['retrieval', ['synonymsFile']], ['soul-maintenance', ['pressureThresholds', 'assistedInputTarget', 'assistedOutputTokens', 'assistedTimeoutMs', 'assistedSessionTokens', 'assistedSessionMs', 'assistedBacklogTurns']], ['generation-recovery', ['lineRepeatChars', 'crossCallRepeatChars', 'maxCycleChars']]] as const) {
    const use = byLegacy.get(capability)!.use
    const fresh = defaults.find(row => row.use === use)?.with
    const targets = declarations.filter(row => row.use === use)
    const legacy = expected.moduleConfigs?.[capability]
    if (!targets.length && !legacy && !expected.modules?.includes(capability)) continue
    for (const row of targets.length ? targets : [undefined]) {
      if (row?.mode === 'disable') continue
      const path = row ? ['capabilities', declarations.indexOf(row), 'with'] : ['moduleConfigs', capability]
      for (const key of keys) {
        const value = fresh?.[key]
        if (value === undefined) continue
        const current = row?.with?.[key] ?? legacy?.[key]
        const id = `${capability}.${key}`
        if (current !== undefined) {
          if (!isDeepStrictEqual(current, value)) conflicts.push(`${id}: 用户已配置不同值`)
          continue
        }
        const config = row ? row.with ??= {} : (expected.moduleConfigs ??= {})[capability] ??= {}
        config[key] = structuredClone(value)
        document!.setIn([...path, key], document!.createNode(value))
        changes.push({ id, before: null, after: value })
      }
    }
  }
  return { status: conflicts.length ? 'conflict' as const : 'ready' as const, conflicts, changes, candidate: conflicts.length ? null : serializeWithoutSharedAlias(document!, expected, 'Soul升级共享引用会连带改变用户定义，请先解除相关引用') }
}
