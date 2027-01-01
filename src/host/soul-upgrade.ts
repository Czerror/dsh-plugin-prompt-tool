import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml'
import type { Document, YAMLSeq } from 'yaml'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { assertModuleDirectory, modulePathExists } from './module-install.ts'
import { packageModulesDir, userModulesDir } from './module-dirs.ts'
import { serializeWithoutSharedAlias, revisionOf } from './module-write.ts'
import { readModuleDefinitionExport } from './module-slices.ts'
import { readModuleUpgradeFiles } from './module-package.ts'
import { MEMORY_ORGANIZE_TASK } from '../engine/auxiliary-dispatch.ts'
import { expandActionsLenient } from '../engine/branch.ts'
import type { AssetFile } from '../shared/asset-transfer.ts'
import { byLegacy, canonicalCapabilityId, parseCapabilities } from '../shared/capabilities/catalog.ts'
import type { ModuleSpec } from './module-spec.ts'
import { decodeAssetFile } from './import-source.ts'
import { isDeepStrictEqual } from 'node:util'

const ASSET_BASELINES: Record<string, readonly string[]> = {
  'assets/templates/agents-template.md': [
    '4a8aefa9742dcea56949705eeda8725a2f8f305edcd58f4d6779c6e14a9350d6',
  ],
  'assets/manifest.yml': [
    '07a57332ebc35dd9655ac1a3fe35c676bda6152c332a46fdaf88ef44a24269e1',
    '8495d82540f34bc82e45b1f9d5b7d5e9d8c1a83e7a13b0c65fba6b89edaeb5e5',
    '0f6ff75d2837be778948a5f0e8ff2e3d4bcbf60e3031214b1694984e19dcfda1',
  ],
  'assets/tools.md': [
    'db689ff2bbfe9e7e15545c1a20681a405970d9587beeef5ddc2c6ef08eb5efe0',
    'a29dc8bd2c914c253c818c42310062996860f75a5835ea39b7329ea556225c9b',
    '154eece766220f1c4bfdbc1b7d0c136e4abc0f47ff8c07b9f35a50e462be7705',
    'ef3eff09e1673b6e2cdc5ffe15e02337abc7d3d8ec17ea314a1711426c9aa899',
    '22acf59ef81d3eae413b3885d61b095c125fae629d339f131a1e41bf0074bb71',
    '9ee7bfcbba11153c2afc0da55815e087007cd6a047503c8705582da3b3873095',
    '88f2f18d6f87777f2e8fc850b5938d063f68f5d9730066f62221ba2aa4cba557',
    'c9da1ae9570967063fb23ee9c381adf42dd22f71e558f9b7341e5db2f370ed0d',
    '97d403ba58b78a0778ed0c4d9324e7c614f6e97abe076a45dbd442db8423ba18',
  ],
}

const RULE_BASELINES: Record<string, readonly string[]> = {
  'soul-self': [
    '9bcdbfd6835b53b4dd3c4f525ba64d61cdad051c3b14622ead749945aa2b25e8',
    'f403307904d28914de0c15e570e73e880f3ee28d41582aaa2bde30087e83435e',
  ],
  'soul-tools': ['7efda0653be65bfeca45c94eabc4515853666690e4158938ae993c551c523a25'],
  'soul-tools-discovery': ['921cd97f50970c505397f0be223c3e858d0d21f157222175cfa077c168500c54'],
  'soul-tools-unavailable': ['9cf3b31ad417752b5af368bdabc6ec5225ed28515a8d4c02c91365bc7bb28642'],
  'soul-echo': ['8c59c2c618d78b970f27bec5ad08762053a81c3e7f59e722dcf47fe4512535cc'],
  'soul-ledger': ['9025aee6be979ae7579f1cd665b304f17b9eb5370fb71da3a8f0a7557a0300a1'],
  'soul-organize-prompt': ['7bfbaa1032085c2ccccfe90e170f4cb0acd5d32751da3fd2dc16e926fc2878f0'],
  'soul-auto-organize': ['e7c78e4737a879b52fc0f10bdea4d601a342a053e35b528cc489bcdc017dae7f'],
  'soul-plan': ['8b1907b55879fb608f65af04f188e0d851b2a59847e3028ffe8fa8083646848a'],
  'soul-scaffold': ['5e138e43da07205228a100efc96abddd689e5c992c1305836b0d91bdea4c3fb6'],
  'soul-ledger-open': [
    '19bc5e0c80643ddca94327d14403f7d1b2d1d9a07b3ab1b8aa68d6886f2768f8',
    '5b3bee71000cc9307deb1fea0ef8c648f7c60a7f940772b4ef8a3f8389bf5d76',
  ],
  'soul-check': [
    '30dafa866d27bf1b05d90e96333320b69644becbd0ff5e50e5144f75fd5a0f4b',
    'ff78b71445ac0efc05aa3ff8cd1f68c4463dc6d9b74ec8b1f5e584a9f309c298',
    '622f1301257f3588c2165abbd10f772daa81da5b5e81ebca4c0f9fd1a5bac430',
  ],
}
const RULE_IDS = ['soul-check', 'soul-ledger-open']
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

export function readSoulUpgradePreview(moduleDir: string) {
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
    apply: '使用 /prompt-tool upgrade {"moduleId":"目标模块","action":"preview"} 审阅。确认时 action=confirm 并原样带回 expectedRevision、expectedSourceDigest、expectedPreviewRevision。升级保留模块私有数据，沿用已有账本，不导入已停用的旧格式资料。' }
  if (!preview.candidate) return result
  result.files = readModuleUpgradeFiles(directory, preview.candidate)
  if (readModuleDefinitionExport(directory).revision !== revision) throw new Error('Soul升级定义已变化，请重新预览')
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
  const rules = expected.rules as Rule[]
  const promptId = 'soul-organize-prompt'
  const prompt = seedRules.items.find(rule => isMap(rule) && rule.get('id') === promptId)
  if (isMap(prompt) && !rules.some(rule => String(rule.id).toLowerCase() === promptId)
    && !expandActionsLenient(rules).some(({ node }) => node.kind === 'auxiliary-prompt'
      && (node.task === MEMORY_ORGANIZE_TASK || node.task === 'soul-continuity-organize'))) {
    const after = prompt.toJSON()
    sourceRules.add(prompt.clone())
    rules.push(after)
    changes.push({ id: promptId, before: null, after })
  }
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
        rules[sourceRules.items.indexOf(current)] = after
        changes.push({ id, before, after })
      }
    }
  }
  for (const [id, fingerprints] of Object.entries(RULE_BASELINES)) {
    const current = sourceRules.items.filter(rule => isMap(rule) && rule.get('id') === id)
    const old = baseRules.items.find(rule => isMap(rule) && rule.get('id') === id)
    const fresh = seedRules.items.find(rule => isMap(rule) && rule.get('id') === id)
    if (current.length !== 1 || !isMap(current[0]) || !isMap(fresh)) {
      if (isMap(old)) conflicts.push(`${id}: 目标规则缺失或重复`)
      continue
    }
    const node = current[0], before = node.toJSON() as Rule
    // 旧填充器负责拼接私有骨架。只更新原版正文，不给仅用骨架的用户补第二份人设。
    if (id === 'soul-self' && hasSkeleton) {
      const config = ['then', 0, 'config']
      if (!node.hasIn([...config, 'text'])) continue
      fresh.setIn([...config, 'fill'], node.getIn([...config, 'fill']))
    }
    const freshValue = fresh.toJSON() as Rule
    if (behavior(knownShape(before, freshValue) as Rule) === behavior(freshValue)) continue
    // 旧规则的条件键可能已更名。仅替换行为与已发布种子相同的可选规则。
    let prior = before
    if (!fingerprints.includes(revisionOf(behavior(before)))) {
      if (!isMap(old)) continue
      prior = old.toJSON() as Rule
      if (behavior(knownShape(before, prior) as Rule) !== behavior(prior)) { conflicts.push(`${id}: 用户已修改规则行为`); continue }
    }
    const after = mergeValue(before, prior, freshValue) as Rule
    rules[sourceRules.items.indexOf(node)] = after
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
  for (const [canonical, keys] of [['retrieval', ['synonymsFile']], ['memory-maintenance', ['pressureThresholds', 'assistedInputTarget', 'assistedOutputTokens', 'assistedTimeoutMs']], ['generation-recovery', ['lineRepeatChars', 'crossCallRepeatChars', 'maxCycleChars']]] as const) {
    const use = byLegacy.get(canonical)!.use
    const capability = Object.keys(expected.moduleConfigs ?? {}).find(key => canonicalCapabilityId(key) === canonical)
      ?? expected.modules?.find(key => canonicalCapabilityId(key) === canonical) ?? canonical
    const fresh = defaults.find(row => row.use === use)?.with
    const targets = declarations.filter(row => row.use === use)
    const legacy = expected.moduleConfigs?.[capability]
    if (!targets.length && !legacy && !expected.modules?.includes(capability)) continue
    for (const declaration of targets.length ? targets : [undefined]) {
      const index = declaration ? declarations.indexOf(declaration) : -1
      const row = expected.capabilities?.[index]
      if (row?.mode === 'disable') continue
      const path = row ? ['capabilities', index, 'with'] : ['moduleConfigs', capability]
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
