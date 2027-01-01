import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { unpackZip } from '../../src/host/asset-archive.ts'
import { dirname, join, resolve, sep } from 'node:path'
import { packageModulesDir } from '../../src/host/module-dirs.ts'
import { parse } from 'yaml'
import { isolatedHome } from '../fixtures/host-harness.mjs'

const { home, moduleRoot } = isolatedHome('pt-package-roundtrip-')
const { moduleImportPreview, previewModuleSource, installModulePackage, exportModulePackage } = await import('../../src/host/module-package.ts')
const { restoreModuleRules, assertModuleDefinitionFormat, loadValidatedModuleDefinition } = await import('../../src/host/module-slices.ts')
const { editModuleRuleContent, editModuleRules, readModuleRules } = await import('../../src/host/module-rules.ts')
const { createModuleCapability, readModuleCapabilities, removeModuleCapability, replaceModuleCapabilities } = await import('../../src/host/module-capabilities.ts')
const { duplicateUserModule, ensureModuleSeed } = await import('../../src/host/module-catalog.ts')
const { readModuleFacts } = await import('../../src/host/module-params.ts')
const { decodeAssetFile } = await import('../../src/host/import-source.ts')
async function unpackExport({ id, content }) {
  const entries = await unpackZip(Buffer.from(content, 'base64'))
  const all = entries.map(({ path, bytes }) => {
    assert.ok(path.startsWith(id + '/'))
    return { path: path.slice(id.length + 1), encoding: 'base64', content: bytes.toString('base64') }
  })
  const files = all.filter(file => file.path !== 'prompt-tool-package.json')
  assert.equal(all.length, files.length + 1)
  return { all, files }
}
const rule = (id, text, extra = {}) => ({ id, enabled: false, then: [{ id: 'inject', kind: 'inject-text', config: { text, ...extra } }] })
const source = (id, extra = {}) => ({ id, name: id, modules: [], rules: [rule('hello', 'SOURCE')], variables: { owner: 'Mia' }, variablesEnabled: false, configOrder: { hello: 40 }, ...extra })
function fixture(id, value = source(id)) {
  const dir = join(moduleRoot, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), '# owner comment\n' + JSON.stringify(value))
  return dir
}
const credentials = preview => ({ targetId: preview.summary.targetId, overwrite: preview.summary.exists, expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision })
async function install(files, targetId) {
  const preview = moduleImportPreview(moduleRoot, files, { targetId })
  return installModulePackage(moduleRoot, files, credentials(preview))
}
const state = dir => readdirSync(dir).sort()

test('启用表损坏时拒绝跨模块互斥选择，保留原有规则状态', t => {
  const id = 'exclusive-target'
  const dir = fixture(id, source(id, { rules: [{ ...rule('hello', 'TARGET'), group: 'mode', groupScope: 'cross-module', exclusive: true }] }))
  restoreModuleRules(dir)
  const before = readModuleRules(dir)
  const config = join(home, '.prompt-tool', 'config.yml')
  writeFileSync(config, '', { flag: 'wx' })
  t.after(() => unlinkSync(config))
  const request = { expectedRevisions: before.revisions, activateRuleId: 'hello' }
  for (const enabled of ['[', 'not-a-list', '[null]']) {
    writeFileSync(config, `schemaVersion: 3\nenabled: ${enabled}\n`)
    assert.throws(() => editModuleRules(dir, request), { code: 'rules-invalid' })
    assert.deepEqual(readModuleRules(dir), before)
  }
  writeFileSync(config, 'schemaVersion: 3\nenabled: []\n')
  assert.equal(editModuleRules(dir, request).rules[0].enabled, true)
})

test('旧模块移除能力后保留参数，全局设置不能重新启用该能力', t => {
  const id = 'legacy-hint'
  const layerSettings = { 'pre-step': { instructionHintMessageTemplate: 'off' } }
  const dir = fixture(id, source(id, { modules: ['instruction-hint'], layerSettings }))
  restoreModuleRules(dir)
  const config = join(home, '.prompt-tool', 'config.yml')
  writeFileSync(config, 'layerSettings: { pre-step: { instructionHint: on } }', { flag: 'wx' })
  t.after(() => unlinkSync(config))
  const hint = readModuleFacts(dir).effectiveConfigs['instruction-hint']
  assert.equal(hint.enabled, true)
  assert.equal(hint.messageTemplate, 'off')
  assert.equal(removeModuleCapability(dir, 'instruction-hint').changed, true)
  assert.ok(!readModuleFacts(dir).effectiveModules.includes('instruction-hint'))
  assert.deepEqual(loadValidatedModuleDefinition(dir).source.layerSettings, layerSettings)
  assert.ok(readModuleCapabilities(dir).capabilities.some(row => row.use === 'plugin.rules'))
})

test('旧模块首次在目录添加能力时展示原有隐式声明，读取不写盘', () => {
  const options = fixture('legacy-params', source('legacy-params', {
    rules: [], layerSettings: {
      'agent-request': { modelTemperature: '0.3' }, 'pre-step': { instructionHintProjectTemplate: 'project' },
      'tool-pipeline': { mainToolMode: 'native' },
    },
  }))
  restoreModuleRules(options)
  const optionsBefore = readModuleCapabilities(options)
  assert.ok(optionsBefore.capabilities.some(entry => entry.use === 'plugin.rules'))
  assert.ok(optionsBefore.capabilities.some(entry => entry.use === 'plugin.presentation'))
  assert.ok(!optionsBefore.capabilities.some(entry => entry.use === 'plugin.instruction-hint' && entry.mode !== 'disable'))
  const request = { action: 'create', capabilityId: 'present-as' }
  assert.equal(createModuleCapability(options, request).changed, true)
  assert.deepEqual(loadValidatedModuleDefinition(options).source.capabilities, optionsBefore.capabilities)
  assert.equal(createModuleCapability(options, request).changed, false)
  const id = 'implicit-capabilities'
  const dir = fixture(id, source(id, {
    layerSettings: { 'tool-pipeline': { customToolApprovalKinds: ['fs'] } },
    customTools: [{ id: 'lookup', description: 'local', parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
      execute: { kind: 'fs', action: 'read', path: 'local.md' } }],
  }))
  restoreModuleRules(dir)
  const before = loadValidatedModuleDefinition(dir)
  const current = readModuleCapabilities(dir)
  assert.equal(loadValidatedModuleDefinition(dir).revision, before.revision)
  assert.deepEqual(new Set(current.capabilities.map(row => row.use)), new Set(['plugin.rules', 'plugin.custom-tools', 'plugin.skill-search']))
  replaceModuleCapabilities(dir, [...current.capabilities, { use: 'official.todo' }], current.revision)
  const saved = loadValidatedModuleDefinition(dir)
  assert.deepEqual(saved.source.modules, before.source.modules)
  assert.deepEqual(saved.source.customTools, before.source.customTools)
  assert.deepEqual(saved.rules, before.rules)
  assert.equal(removeModuleCapability(dir, 'tool-config-engine').changed, true)
  assert.deepEqual(loadValidatedModuleDefinition(dir).source.customTools, before.source.customTools)
  assert.ok(!readModuleCapabilities(dir).capabilities.some(row => row.use === 'plugin.custom-tools'))
})

test('能力声明独立导入、按版本编辑并从具名定义导出，拒绝非法来源和过期覆盖', async () => {
  const id = 'declared-capabilities'
  const files = spec => [{ path: 'module.yml', content: JSON.stringify({ id, ...spec }) }]
  const capabilities = [{ use: 'official.filesystem', tools: ['read'] }]
  assert.throws(() => moduleImportPreview(moduleRoot, files({ composition: 'rule-engine' }), {}))
  await install([{ path: 'module.yml', content: `id: ${id}\ncapabilities:\n  - use: official.filesystem # keep-read-note\n    tools: [read]\n` }], id)
  const dir = join(moduleRoot, id)
  assert.deepEqual(loadValidatedModuleDefinition(dir).source.capabilities, capabilities)
  const request = { action: 'create', capabilityId: 'present-as' }
  assert.equal(createModuleCapability(dir, request).changed, true)
  assert.equal(createModuleCapability(dir, request).changed, false)
  assert.deepEqual(readModuleCapabilities(dir).capabilities, [...capabilities, { use: 'plugin.presentation' }])
  assert.equal(removeModuleCapability(dir, request.capabilityId).changed, true)
  assert.deepEqual(readModuleCapabilities(dir).capabilities, capabilities)
  assert.throws(() => moduleImportPreview(moduleRoot, files({ modules: [], capabilities: [{ use: './evil' }] }), {}))
  const added = editModuleRules(dir, { expectedRevisions: readModuleRules(dir).revisions, edits: [{ previousId: null, rule: rule('first', 'ONE') }] })
  editModuleRuleContent(dir, { previousId: 'first', rule: rule('first', 'TWO') }, added.revisions)
  const initial = readModuleCapabilities(dir)
  const settings = join(dir, 'rules', '_settings.yml')
  writeFileSync(settings, '# preserve\n' + readFileSync(settings, 'utf8'))
  assert.throws(() => replaceModuleCapabilities(dir, [], initial.revision), { code: 'module-capability-conflict' })
  const current = readModuleCapabilities(dir)
  assert.deepEqual(current.capabilities, capabilities)
  const entries = [{ use: 'official.subagent', audience: 'main', with: { modelDiscovery: true } }, ...capabilities]
  const saved = replaceModuleCapabilities(dir, entries, current.revision)
  assert.notEqual(saved.revision, current.revision)
  assert.match(readFileSync(settings, 'utf8'), /# preserve/)
  assert.match(readFileSync(settings, 'utf8'), /official\.filesystem\s+# keep-read-note/)
  const exported = await exportModulePackage(moduleRoot, { id, mode: 'definition' })
  const definition = parse(exported.content)
  assert.deepEqual(definition.capabilities, entries)
  assert.equal(definition.rules[0].then[0].config.text, 'TWO')
  assert.deepEqual(parse(readFileSync(join(dir, 'module.yml'), 'utf8')).capabilities, capabilities)
  assert.deepEqual(replaceModuleCapabilities(dir, [], saved.revision).capabilities, [])
})

test('模块包往返导出具名规则的手改，导入沿用完整定义并保留素材和变量', async () => {
  const blocked = 'blocked-seed', healthy = 'healthy-seed'
  const packageRoot = join(home, 'recovery-seeds')
  const sourcePackageRoot = resolve(packageModulesDir())
  for (const seed of [blocked, healthy]) {
    const dir = join(packageRoot, seed)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'module.yml'), JSON.stringify(source(seed)))
  }
  const rootOnly = fixture('root-only')
  const rootSource = readFileSync(join(rootOnly, 'module.yml'), 'utf8')
  const slicesOnly = fixture('slices-only', source('slices-only', { rules: [rule('hello', 'USER EDIT')] }))
  restoreModuleRules(slicesOnly)
  unlinkSync(join(slicesOnly, 'module.yml'))
  const rulePath = join(slicesOnly, 'rules', 'hello.yml')
  const originalRule = readFileSync(rulePath, 'utf8')
  const partial = join(moduleRoot, 'partial-slices')
  mkdirSync(join(partial, 'rules'), { recursive: true })
  const partialRoot = fixture('partial-root')
  const partialRootDefinition = readFileSync(join(partialRoot, 'module.yml'), 'utf8')
  mkdirSync(join(partialRoot, 'rules'))
  writeFileSync(join(partialRoot, 'rules', 'user.yml'), 'PRESERVED')
  const damagedStage = join(moduleRoot, `.${blocked}.install-ABC123`)
  mkdirSync(moduleRoot, { recursive: true })
  writeFileSync(damagedStage, 'BROKEN STAGE')
  const warnings = []
  for (const name of ['existsSync', 'lstatSync', 'realpathSync', 'readdirSync', 'readFileSync']) {
    const original = fs[name]
    mock.method(fs, name, (path, ...args) => {
      if (typeof path !== 'string') return original(path, ...args)
      const absolute = resolve(path)
      if (absolute === sourcePackageRoot) return original(packageRoot, ...args)
      if (!absolute.startsWith(sourcePackageRoot + sep)) return original(path, ...args)
      return original(packageRoot + absolute.slice(sourcePackageRoot.length), ...args)
    })
  }
  syncBuiltinESMExports()
  let seeded
  try {
    seeded = ensureModuleSeed(moduleRoot, message => warnings.push(message))
    assert.deepEqual(ensureModuleSeed(moduleRoot).created, [])
  }
  finally { mock.restoreAll(); syncBuiltinESMExports() }
  assert.equal(existsSync(join(moduleRoot, blocked)), false, '受阻模块不能被同名种子盖掉')
  assert.equal(readFileSync(damagedStage, 'utf8'), 'BROKEN STAGE')
  assert.deepEqual(seeded.created, [healthy], '健康模块继续播种')
  assert.deepEqual(parse(readFileSync(join(moduleRoot, healthy, 'module.yml'), 'utf8')), source(healthy))
  assert.equal(loadValidatedModuleDefinition(rootOnly).rules[0].then[0].config.text, 'SOURCE')
  assert.equal(readFileSync(join(rootOnly, 'module.yml'), 'utf8'), rootSource)
  assert.match(readFileSync(join(slicesOnly, 'module.yml'), 'utf8'), /USER EDIT/)
  assert.equal(readFileSync(rulePath, 'utf8'), originalRule)
  assert.deepEqual(state(partial), ['rules'])
  assert.deepEqual(state(join(partial, 'rules')), [])
  assert.equal(readFileSync(join(partialRoot, 'module.yml'), 'utf8'), partialRootDefinition)
  assert.deepEqual(state(partialRoot), ['module.yml', 'rules'])
  assert.equal(readFileSync(join(partialRoot, 'rules', 'user.yml'), 'utf8'), 'PRESERVED')
  assert.ok(warnings.some(message => message.includes(blocked)), '坏备份单独告警')
  assert.ok(warnings.some(message => message.includes('partial-slices')), '不完整切片的补根失败单独告警')
  const id = 'roundtrip-source', dir = fixture(id)
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'notice.txt'), 'PACKAGED TEMPLATE')
  const spec = source(id, { variableGroup: 'partner,roundtrip-source', rules: [{
    ...rule('hello', 'TOP'), if: { scope: { audience: 'main' } },
    then: [...rule('hello', 'TOP').then, { id: 'identity', kind: 'persona', stripDefaultIdentity: 'harness' }],
    else: [{ if: { scope: { audience: 'subagent' } }, then: [{ id: 'nested', kind: 'inject-text', config: { templateFile: './assets/%6Eotice.txt' } }],
      else: [{ id: 'fallback', kind: 'request-retry', templateFile: './assets/notice.txt' }] }],
  }] })
  writeFileSync(join(dir, 'module.yml'), '# owner comment\n' + JSON.stringify(spec))
  restoreModuleRules(dir)
  const rootDefinition = readFileSync(join(dir, 'module.yml'), 'utf8')
  const read = readModuleRules(dir)
  spec.rules[0].then[0].config.text = 'COMMITTED'
  editModuleRules(dir, { expectedRevisions: read.revisions, edits: [{ previousId: 'hello', rule: spec.rules[0] }] })
  assert.equal(readFileSync(join(dir, 'module.yml'), 'utf8'), rootDefinition, '保存规则不改写安装时定义')
  const ruleFile = join(dir, 'rules', 'hello.yml')
  const onDisk = readFileSync(ruleFile, 'utf8')
  assert.match(onDisk, /COMMITTED/)
  writeFileSync(ruleFile, onDisk.replace('COMMITTED', 'EXTERNAL'))
  spec.rules[0].then[0].config.text = 'EXTERNAL'
  writeFileSync(join(dir, 'rules', 'orphan.yml'), 'FORGED SLICE')
  writeFileSync(join(dir, 'memory.md'), 'PRIVATE MEMORY')
  const before = state(dir)
  const writes = []
  for (const name of ['writeFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'renameSync']) mock.method(fs, name, (...args) => { writes.push(name); throw new Error('预览写盘：' + args[0]) })
  syncBuiltinESMExports()
  let preview
  try { preview = await exportModulePackage(moduleRoot, { id, mode: 'zip', preview: true }) }
  finally { mock.restoreAll(); syncBuiltinESMExports() }
  assert.deepEqual(writes, [])
  assert.deepEqual(state(dir), before)
  assert.equal(readFileSync(join(dir, 'rules', 'orphan.yml'), 'utf8'), 'FORGED SLICE')
  assert.equal(existsSync(join(dir, 'module.yml')), true)
  const copy = duplicateUserModule(id, moduleRoot)
  assert.equal(copy.ok, true, JSON.stringify(copy))
  const copiedRoot = readFileSync(join(moduleRoot, copy.id, 'module.yml'), 'utf8')
  assert.match(copiedRoot, /EXTERNAL/)
  assert.equal(parse(copiedRoot).id, copy.id)
  assert.equal(parse(copiedRoot).variableGroup, undefined)
  assert.equal(loadValidatedModuleDefinition(dir).variableGroup, spec.variableGroup)
  const copiedDefinition = await exportModulePackage(moduleRoot, { id: copy.id, mode: 'definition' })
  assert.match(copiedDefinition.content, /EXTERNAL/)
  assert.equal(readFileSync(join(moduleRoot, copy.id, 'memory.md'), 'utf8'), 'PRIVATE MEMORY')
  unlinkSync(join(dir, 'assets', 'notice.txt'))
  const backup = await exportModulePackage(moduleRoot, { id, mode: 'definition' })
  assert.deepEqual(parse(backup.content).rules[0].else, spec.rules[0].else)
  assert.deepEqual(backup.files.map(file => file.path), ['module.yml'])
  const partialZip = await exportModulePackage(moduleRoot, { id, mode: 'zip' })
  const { files: partialFiles, all: partialPackage } = await unpackExport(partialZip)
  assert.deepEqual(partialFiles.map(file => file.path), ['module.yml'])
  assert.equal(decodeAssetFile(partialFiles[0]).toString('utf8'), backup.content)
  assert.throws(() => moduleImportPreview(moduleRoot, partialPackage, { targetId: 'incomplete' }), /缺失模板资源/)
  assert.equal(readFileSync(join(dir, 'module.yml'), 'utf8'), rootDefinition)
  writeFileSync(join(dir, 'assets', 'notice.txt'), 'NEW TEMPLATE')
  const written = await exportModulePackage(moduleRoot, { id, mode: 'definition', expectedRevision: backup.revision, writeBack: 'only' })
  assert.equal(written.content, '')
  assert.equal(readFileSync(join(dir, 'module.yml'), 'utf8'), backup.content)
  await assert.rejects(exportModulePackage(moduleRoot, { id, mode: 'zip', expectedRevision: preview.revision }), { code: 'module-preview-stale' })
  preview = await exportModulePackage(moduleRoot, { id, mode: 'zip', preview: true })
  const definition = await exportModulePackage(moduleRoot, { id, mode: 'definition' })
  assert.match(definition.content, /owner comment/)
  assert.match(definition.content, /EXTERNAL/)
  assert.doesNotMatch(definition.content, /FORGED SLICE/)
  const exported = await exportModulePackage(moduleRoot, { id, mode: 'zip', expectedRevision: preview.revision, writeBack: 'export' })
  const { files, all: withManifest } = await unpackExport(exported)
  assert.equal(decodeAssetFile(files.find(file => file.path === 'module.yml')).toString('utf8'), readFileSync(join(dir, 'module.yml'), 'utf8'))
  assert.deepEqual(files.map(file => file.path).sort(), ['assets/notice.txt', 'module.yml'])
  const plain = await install(withManifest, 'plain-copy')
  const drifted = [...files, { path: 'rules/hello.yml', content: 'id: forged\ndo: []\n' }, { path: 'rules/_settings.yml', content: 'rules: {}\n' }, { path: 'rules/variables.yml', content: 'owner: INJECTED\n' }]
  const beforeInput = JSON.stringify(drifted)
  const attached = await install(drifted, 'slice-copy')
  assert.equal(JSON.stringify(drifted), beforeInput, '入站切片不覆盖交换定义')
  for (const id of [plain.id, attached.id]) {
    const copied = join(moduleRoot, id)
    const installedRoot = readFileSync(join(copied, 'module.yml'), 'utf8')
    assert.equal(parse(installedRoot).id, id)
    assert.match(installedRoot, /EXTERNAL/)
    const restored = loadValidatedModuleDefinition(copied)
    assert.equal(restored.variableGroup, undefined)
    assert.equal(restored.rules[0].id, 'hello')
    assert.deepEqual(restored.rules[0].then, spec.rules[0].then)
    assert.deepEqual(restored.rules[0].else, spec.rules[0].else)
    assert.equal(restored.rules[0].enabled, false)
    assert.equal(restored.configOrder.hello, 40)
    assert.deepEqual(restored.variables, { owner: 'Mia' })
    assert.equal(restored.variablesEnabled, false)
    assert.equal(readFileSync(join(copied, 'assets', 'notice.txt'), 'utf8'), 'NEW TEMPLATE')
    assert.equal(existsSync(join(copied, 'memory.md')), false)
    assert.equal(existsSync(join(copied, 'agent.cordis.yml')), false)
    assert.match((await exportModulePackage(moduleRoot, { id, mode: 'definition' })).content, /owner comment/)
  }
  const attachments = ['preset.yml', 'converted.yml']
  for (const path of attachments) writeFileSync(join(dir, path), 'ATTACHMENT')
  const zip = await exportModulePackage(moduleRoot, { id, mode: 'zip' })
  const archive = [{ path: zip.filename, content: zip.content, encoding: zip.encoding }]
  await assert.rejects(previewModuleSource(moduleRoot, (await unpackExport(zip)).files, {}), '无清单时不能代选根定义')
  const incoming = await previewModuleSource(moduleRoot, archive, { targetId: 'with-attachments' })
  const installed = await installModulePackage(moduleRoot, incoming, credentials(incoming))
  for (const path of attachments) assert.equal(readFileSync(join(moduleRoot, installed.id, path), 'utf8'), 'ATTACHMENT')
  await assert.rejects(previewModuleSource(moduleRoot, [...withManifest, { path: 'extra.txt', content: 'undeclared' }], {}), /集合/)
  await assert.rejects(previewModuleSource(moduleRoot, withManifest.map(file => file.path === 'assets/notice.txt' ? { ...file, content: 'TAMPERED', encoding: 'utf8' } : file), {}), /摘要/)
})

test('中断交换先恢复原规则，保留已提交目录，备份有歧义或越界时拒绝回退旧根', () => {
  const root = join(home, 'swap-recovery')
  const dir = join(root, 'interrupted')
  const rules = join(dir, 'rules')
  const stage = join(dir, '.rules-swap-ABC123')
  const backup = join(stage, 'previous')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify(source('interrupted')))
  restoreModuleRules(dir)
  mkdirSync(stage)
  fs.cpSync(rules, join(stage, 'rules'), { recursive: true })
  const file = join(rules, 'hello.yml')
  const latest = readFileSync(file, 'utf8').replace('SOURCE', 'LATEST')
  writeFileSync(file, latest)
  fs.renameSync(rules, backup)
  ensureModuleSeed(root)
  assert.equal(readFileSync(file, 'utf8'), latest)

  const stale = join(dir, '.rules-swap-DEF456')
  mkdirSync(stale)
  fs.cpSync(rules, join(stale, 'previous'), { recursive: true })
  writeFileSync(file, latest.replace('LATEST', 'COMMITTED'))
  restoreModuleRules(dir)
  assert.equal(readModuleRules(dir).rules[0].then[0].config.text, 'COMMITTED')

  const outside = join(home, 'outside-rules')
  fs.renameSync(rules, outside)
  if (existsSync(stale)) fs.renameSync(stale, join(home, 'previous-swap'))
  const linked = join(dir, '.rules-swap-GHI789')
  fs.cpSync(outside, join(linked, 'rules'), { recursive: true })
  symlinkSync(outside, join(linked, 'previous'), 'junction')
  assert.throws(() => restoreModuleRules(dir))
  assert.equal(existsSync(rules), false)
  assert.match(readFileSync(join(outside, 'hello.yml'), 'utf8'), /COMMITTED/)

  fs.renameSync(linked, join(home, 'linked-swap'))
  const broken = join(dir, '.rules-swap-PQR678')
  const previous = join(broken, 'previous')
  fs.cpSync(outside, join(broken, 'rules'), { recursive: true })
  fs.cpSync(outside, previous, { recursive: true })
  const settings = join(previous, '_settings.yml')
  const original = readFileSync(settings, 'utf8')
  writeFileSync(settings, original.replace('interrupted', 'foreign'))
  assert.throws(() => restoreModuleRules(dir))
  assert.equal(existsSync(rules), false)
  writeFileSync(settings, original)
  writeFileSync(join(previous, 'hello.yml'), 'id: hello\n')
  assert.throws(() => restoreModuleRules(dir))
  assert.equal(existsSync(rules), false)
  assert.match(readFileSync(join(broken, 'rules', 'hello.yml'), 'utf8'), /COMMITTED/)
  unlinkSync(join(previous, 'hello.yml'))
  assert.throws(() => restoreModuleRules(dir))
  assert.equal(existsSync(rules), false)
  assert.match(readFileSync(join(broken, 'rules', 'hello.yml'), 'utf8'), /COMMITTED/)
  fs.renameSync(broken, join(home, 'broken-swap'))
  for (const name of ['.rules-swap-JKL012', '.rules-swap-MNO345']) {
    fs.cpSync(outside, join(dir, name, 'rules'), { recursive: true })
    fs.cpSync(outside, join(dir, name, 'previous'), { recursive: true })
  }
  assert.throws(() => restoreModuleRules(dir))
  assert.equal(existsSync(rules), false)
})

test('模块包往返保留声明、同序规则与 YAML 引用，跨切片引用按值展开', async () => {
  const id = 'committed-source'
  const definition = '# original comment\nid: committed-source\nname: committed-source\nmodules: []\nvariables: {}\nvariablesEnabled: false\nconfigOrder: { second: 2, first: 2, future: 9 }\nunknown: &metadata { owner: Mia }\nother: *metadata\nrules:\n  - ' + JSON.stringify(rule('second', 'SECOND')) + '\n  - ' + JSON.stringify(rule('first', 'FIRST')) + '\n'
  await install([{ path: 'module.yml', content: definition }], id)
  const dir = join(moduleRoot, id)
  const { isAlias, parseDocument } = await import('yaml')
  const original = readModuleRules(dir)
  assert.deepEqual(original.rules.map(rule => rule.id), ['second', 'first'])
  const expected = parse(definition)
  expected.rules[0].name = 'Renamed'
  const saved = editModuleRuleContent(dir, { previousId: 'second', rule: expected.rules[0] }, original.revisions)
  assert.equal(saved.rule.name, 'Renamed')
  const exported = await exportModulePackage(moduleRoot, { id, mode: 'definition' })
  assert.deepEqual(parse(exported.content), expected)
  assert.match(exported.content, /original comment/)
  assert.match(exported.content, /other: \*metadata/)

  const splitId = 'cross-file-aliases'
  const split = definition.replaceAll(id, splitId)
    .replace('variables: {}', 'variables: # keep variable map\n  one: &body SECOND # keep variable entry\n  two: *body')
    .replace('other: *metadata', 'other: *metadata\nmetadataText: *body')
    .replace('"SECOND"', '*body')
  await install([{ path: 'module.yml', content: split }], splitId)
  const splitDirectory = join(moduleRoot, splitId, 'rules')
  const vars = readFileSync(join(splitDirectory, 'variables.yml'), 'utf8')
  assert.match(vars, /keep variable entry/)
  assert.match(vars, /two: \*body/)
  const exportedSplit = await exportModulePackage(moduleRoot, { id: splitId, mode: 'definition' })
  assert.deepEqual(parse(exportedSplit.content), parse(split))
  assert.match(exportedSplit.content, /keep variable map/)
  assert.match(exportedSplit.content, /two: \*body/)

  const settingsFile = join(splitDirectory, '_settings.yml')
  const annotated = 'id: annotated-settings\nname: annotated-settings\nmodules: []\n# switch before key\nvariablesEnabled: &shared false\nrules:\n  - id: annotated\n    # enabled before key\n    enabled: *shared\n    then: [{ id: text, kind: inject-text, config: { text: hi } }]\nflag: *shared\n'
  await install([{ path: 'module.yml', content: annotated }], 'annotated-settings')
  const installedSettings = readFileSync(join(moduleRoot, 'annotated-settings', 'rules', '_settings.yml'), 'utf8')
  const installed = parseDocument(installedSettings)
  const switchNode = installed.get('variablesEnabled', true)
  const enabledNode = installed.getIn(['rules', 'annotated', 'enabled'], true)
  assert.ok(isAlias(switchNode) ? switchNode.resolve(installed) === enabledNode
    : isAlias(enabledNode) && enabledNode.resolve(installed) === switchNode)
  assert.match(installedSettings, /flag: \*shared/)
  for (const comment of ['switch before key', 'enabled before key']) assert.ok(installedSettings.includes(comment), comment)
  const annotatedExport = await exportModulePackage(moduleRoot, { id: 'annotated-settings', mode: 'definition' })
  assert.deepEqual(parse(annotatedExport.content), parse(annotated))
  const linked = parseDocument(annotatedExport.content)
  const exportedLinks = [linked.get('variablesEnabled', true), linked.getIn(['rules', 0, 'enabled'], true), linked.get('flag', true)]
  const anchorOf = node => isAlias(node) ? node.resolve(linked) : node
  assert.ok(exportedLinks.every(node => anchorOf(node) === anchorOf(exportedLinks[0])), '导出后仍引用同一设置值')
  for (const comment of ['switch before key', 'enabled before key']) assert.ok(annotatedExport.content.includes(comment), comment)
  const reused = annotated.replaceAll('annotated-settings', 'reused-anchor').replace('flag: *shared', 'flag: *shared\nsecond: &shared true\ncopy: *shared')
  await install([{ path: 'module.yml', content: reused }], 'reused-anchor')
  const distinct = parseDocument(readFileSync(join(moduleRoot, 'reused-anchor', 'rules', '_settings.yml'), 'utf8'))
  const ruleSwitch = distinct.getIn(['rules', 'annotated', 'enabled'], true)
  const flag = distinct.getIn(['module', 'flag'], true)
  assert.ok(isAlias(flag) && flag.resolve(distinct) === ruleSwitch, '同名锚点按原先各自的引用分组')
  const settingsDoc = parseDocument(readFileSync(settingsFile, 'utf8'))
  settingsDoc.setIn(['rules', 'first', 'then'], [{ id: 'ignored', kind: 'inject-text', config: { text: 'WRONG OWNER' } }])
  settingsDoc.getIn(['rules', 'second', 'order'], true).comment = ' keep order comment'
  settingsDoc.setIn(['rules', 'second', 'enabled'], false)
  settingsDoc.getIn(['rules', 'second', 'enabled'], true).comment = ' keep enabled comment'
  const enabled = settingsDoc.get('variablesEnabled', true)
  enabled.comment = ' keep variable switch comment'
  settingsDoc.setIn(['module', 'bySettings'], settingsDoc.createAlias(enabled, 'body'))
  writeFileSync(settingsFile, settingsDoc.toString())
  const secondFile = join(splitDirectory, 'second.yml')
  const secondDoc = parseDocument(readFileSync(secondFile, 'utf8'))
  secondDoc.setIn(['then', 0, 'config', 'summary'], secondDoc.createAlias(secondDoc.getIn(['then', 0, 'config', 'text'], true), 'body'))
  writeFileSync(secondFile, secondDoc.toString())
  const assembled = await exportModulePackage(moduleRoot, { id: splitId, mode: 'definition' })
  const assembledValue = parse(assembled.content)
  assert.equal(assembledValue.bySettings, false)
  assert.deepEqual(assembledValue.rules.find(rule => rule.id === 'first').then, parse(split).rules.find(rule => rule.id === 'first').then)
  assert.deepEqual(assembledValue.variables, { one: 'SECOND', two: 'SECOND' })
  assert.equal(assembledValue.rules[0].then[0].config.summary, 'SECOND')
  for (const name of ['keep order comment', 'keep enabled comment', 'keep variable switch comment']) assert.match(assembled.content, new RegExp(name))

  const aliasedId = 'aliased-rules'
  const makeRule = (id, actions) => `  - id: ${id}\n    then: ${actions}\n`
  const actions = '[{ id: inject, kind: inject-text, config: { text: &body ORIGINAL, summary: *body } }]'
  const aliased = 'id: aliased-rules\nmodules: []\nrules:\n'
    + makeRule('anchor', '&actions ' + actions + ' # original rule comment') + makeRule('peer', '*actions') + makeRule('solo', actions.replaceAll('body', 'soloBody'))
    + makeRule('unrelated', actions.replace('&body ', '').replace('*body', 'ORIGINAL'))
  await install([{ path: 'module.yml', content: aliased }], aliasedId)
  const aliasDir = join(moduleRoot, aliasedId)
  const state = readModuleRules(aliasDir)
  const unrelated = state.rules.find(rule => rule.id === 'unrelated')
  assert.equal(editModuleRuleContent(aliasDir, { previousId: unrelated.id, rule: { ...unrelated, name: 'Edited' } }, state.revisions).rule.name, 'Edited')
  for (const ruleId of ['anchor', 'solo']) {
    const current = readModuleRules(aliasDir)
    const rule = current.rules.find(rule => rule.id === ruleId)
    const changed = structuredClone(rule)
    changed.then[0].config.text = 'CHANGED'
    assert.throws(() => editModuleRuleContent(aliasDir, { previousId: ruleId, rule: changed }, current.revisions), { code: 'shared-alias' }, ruleId)
  }
  const current = readModuleRules(aliasDir)
  const peer = current.rules.find(rule => rule.id === 'peer')
  assert.equal(editModuleRuleContent(aliasDir, { previousId: peer.id, rule: { ...peer, name: 'Peer' } }, current.revisions).rule.name, 'Peer')
  const aliasExport = await exportModulePackage(moduleRoot, { id: aliasedId, mode: 'definition' })
  assert.deepEqual(parse(aliasExport.content).rules.slice(0, 2).map(item => item.then[0].config.text), ['ORIGINAL', 'ORIGINAL'])
  assert.match(aliasExport.content, /summary: \*soloBody/)
  const anchorFile = join(aliasDir, 'rules', 'anchor.yml')
  const anchorText = readFileSync(anchorFile, 'utf8')
  assert.match(anchorText, /original rule comment/)
  writeFileSync(anchorFile, anchorText.replaceAll('ORIGINAL', 'EXTERNAL') + '# named author comment\n')
  const splitAlias = (await exportModulePackage(moduleRoot, { id: aliasedId, mode: 'definition' })).content
  assert.deepEqual(parse(splitAlias).rules.slice(0, 2).map(item => item.then[0].config.text), ['EXTERNAL', 'ORIGINAL'])
  assert.match(splitAlias, /original rule comment/)
  assert.match(splitAlias, /named author comment/)
  assert.match(splitAlias, /summary: \*soloBody/)
  const edited = readModuleRules(aliasDir)
  const unlinked = edited.rules.find(rule => rule.id === 'unrelated')
  const switched = editModuleRules(aliasDir, { expectedRevisions: edited.revisions,
    edits: [{ previousId: unlinked.id, rule: { ...unlinked, enabled: false }, settingsChanged: true }] })
  assert.equal(switched.rules.find(rule => rule.id === unlinked.id).enabled, false)
  assert.deepEqual(switched.rules.slice(0, 2).map(item => item.then[0].config.text), ['EXTERNAL', 'ORIGINAL'])
})

test('同名包内模板回退只接受缺失资产，用户覆盖和包内变更使缓存失效', () => {
  const packageRoot = join(home, 'packaged-modules')
  const sourcePackageRoot = resolve(packageModulesDir())
  const id = 'asset-fallback'
  const dir = fixture(id, source(id, { rules: [rule('hello', 'SOURCE', { templateFile: './assets/notice.json' })] }))
  const packaged = join(packageRoot, id)
  mkdirSync(join(packaged, 'assets'), { recursive: true })
  const packageDefinition = join(packaged, 'module.yml')
  writeFileSync(packageDefinition, JSON.stringify({ id }))
  const packageAsset = join(packaged, 'assets', 'notice.json')
  writeFileSync(packageAsset, '"PACKAGE"')

  for (const name of ['existsSync', 'lstatSync', 'realpathSync']) {
    const original = fs[name]
    mock.method(fs, name, (path, ...args) => original(
      typeof path === 'string' && resolve(path) === sourcePackageRoot ? packageRoot : path, ...args))
  }
  syncBuiltinESMExports()
  try {
    writeFileSync(packageDefinition, JSON.stringify({ id: 'other-module' }))
    assert.throws(() => restoreModuleRules(dir), /身份不匹配/)
    writeFileSync(packageDefinition, JSON.stringify({ id }))
    restoreModuleRules(dir)
    loadValidatedModuleDefinition(dir)
    assertModuleDefinitionFormat(dir)
    mkdirSync(join(dir, 'assets'))
    const localAsset = join(dir, 'assets', 'notice.json')
    writeFileSync(localAsset, '')
    assert.throws(() => loadValidatedModuleDefinition(dir), /not valid JSON/)

    writeFileSync(localAsset, '"USER"')
    writeFileSync(packageDefinition, JSON.stringify({ id: 'other-module' }))
    loadValidatedModuleDefinition(dir)
    assertModuleDefinitionFormat(dir)
    writeFileSync(packageDefinition, JSON.stringify({ id }))
    rmSync(localAsset)
    loadValidatedModuleDefinition(dir)
    assertModuleDefinitionFormat(dir)
    writeFileSync(packageAsset, 'INVALID')
    assert.throws(() => loadValidatedModuleDefinition(dir), /not valid JSON/)

    writeFileSync(packageAsset, '"PACKAGE"')
    loadValidatedModuleDefinition(dir)
    assertModuleDefinitionFormat(dir)
    rmdirSync(join(dir, 'assets'))
    symlinkSync(join(packaged, 'assets'), join(dir, 'assets'), 'junction')
    assert.throws(() => loadValidatedModuleDefinition(dir), /包含链接/)
  } finally { mock.restoreAll(); syncBuiltinESMExports() }
})

test('模块私有 data/ 不随包导出；覆盖安装旧数据优先，包内只补缺失', async () => {
  const id = 'data-keep', dir = fixture(id)
  mkdirSync(join(dir, 'data'))
  writeFileSync(join(dir, 'data', 'ledger.jsonl'), 'OLD LEDGER\n')
  writeFileSync(join(dir, 'data', 'existing.txt'), 'LOCAL')
  restoreModuleRules(dir)
  writeFileSync(join(dir, 'module.yml'), 'BROKEN EXCHANGE SOURCE')

  const preview = await exportModulePackage(moduleRoot, { id, mode: 'zip', preview: true })
  const exported = await exportModulePackage(moduleRoot, { id, mode: 'zip', expectedRevision: preview.revision })
  const { files } = await unpackExport(exported)
  assert.deepEqual(files.map(file => file.path).sort(), ['module.yml'], 'data/ 不随包分享')

  const packaged = [
    { path: 'module.yml', content: JSON.stringify(source('data-keep')) },
    { path: process.platform === 'win32' ? 'Data/existing.txt' : 'data/existing.txt', content: 'PACKAGED' },
    { path: 'data/new.txt', content: 'PACKAGED NEW' },
  ]
  const overwritePreview = moduleImportPreview(moduleRoot, packaged, { targetId: 'data-keep', overwrite: true })
  await installModulePackage(moduleRoot, packaged, { ...credentials(overwritePreview), overwrite: true })
  assert.equal(readFileSync(join(moduleRoot, 'data-keep', 'data', 'ledger.jsonl'), 'utf8'), 'OLD LEDGER\n', '旧账本不被覆盖')
  assert.equal(readFileSync(join(moduleRoot, 'data-keep', 'data', 'existing.txt'), 'utf8'), 'LOCAL')
  assert.equal(readFileSync(join(moduleRoot, 'data-keep', 'data', 'new.txt'), 'utf8'), 'PACKAGED NEW', '包内只补缺失')
})

test('整目录安装在预览或暂存后发现根定义变化时保留新内容', async () => {
  const { previewModuleDataImport, applyModuleDataImport } = await import('../../src/host/module-data-import.ts')
  const id = 'root-conflict', dir = fixture(id), root = join(dir, 'module.yml')
  restoreModuleRules(dir)
  const files = [{ path: 'module.yml', content: JSON.stringify(source(id)) }]
  const preview = moduleImportPreview(moduleRoot, files, { targetId: id, overwrite: true })
  const saved = readFileSync(root, 'utf8') + '\n# after preview\n'
  writeFileSync(root, saved)
  await assert.rejects(installModulePackage(moduleRoot, preview, credentials(preview)), { code: 'module-preview-stale' })
  assert.equal(readFileSync(root, 'utf8'), saved)

  writeFileSync(join(home, 'note.txt'), 'note')
  const request = { moduleId: id, sourceDirectory: home, paths: ['note.txt'] }
  const { revision } = previewModuleDataImport(dir, request)
  const latest = saved + '# after staging\n'
  await assert.rejects(applyModuleDataImport(dir, { ...request, expectedRevision: revision }, {
    signal: new AbortController().signal,
    beforeCommit: () => writeFileSync(root, latest),
    async commit() {},
  }))
  assert.equal(readFileSync(root, 'utf8'), latest)
  assert.equal(existsSync(join(dir, 'data', 'note.txt')), false)
})

test('复制模块保留账本引用、收口与未结事项，副本独立追加', async () => {
  const { readMemoryLedgerProjection, appendMemoryLedger, closeMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  const id = 'ledger-copy-source', dir = fixture(id, source(id, { modules: ['module-data'] }))
  restoreModuleRules(dir)
  const caller = { sessionId: 'owner' }
  const close = (directory, targetId) => closeMemoryLedger(directory, { targetId, outcome: 'completed', reason: 'done' }, caller)
  appendMemoryLedger(dir, { type: 'shelved', pending: true, text: 'one' }, caller)
  close(dir, readMemoryLedgerProjection(dir).items[0].id)
  appendMemoryLedger(dir, { type: 'shelved', pending: true, text: 'two' }, caller)
  const original = readMemoryLedgerProjection(dir)
  const copy = duplicateUserModule(id, moduleRoot)
  assert.equal(copy.ok, true)
  const target = join(moduleRoot, copy.id), copied = readMemoryLedgerProjection(target)
  assert.equal(copied.entries[1].targetId, copied.entries[0].id)
  assert.deepEqual(copied.items.map(item => item.entry.text), ['two'])
  assert.equal(copied.items[0].id, original.items[0].id)
  const closed = close(target, copied.items[0].id)
  assert.equal(closed.entry.targetId, copied.items[0].id)
  assert.equal(closed.appended, true)
  assert.deepEqual(close(target, copied.items[0].id), { ...closed, appended: false })
  appendMemoryLedger(target, { type: 'fact', text: 'copy only' }, caller)
  assert.equal(readMemoryLedgerProjection(target).total, 5)
  const second = duplicateUserModule(copy.id, moduleRoot)
  assert.equal(second.ok, true)
  const replay = readMemoryLedgerProjection(join(moduleRoot, second.id))
  assert.equal(replay.entries[3].targetId, replay.entries[2].id)
  assert.equal(replay.open, 0)
  assert.deepEqual(readMemoryLedgerProjection(dir), original)
})

test('普通资料与私有记忆分开，清单和导入不写私有目录', async () => {
  const { appendModuleLine } = await import('../../src/host/module-files.ts')
  const { readMemoryLedgerProjection, appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  const { previewModuleDataImport } = await import('../../src/host/module-data-import.ts')
  const { runModuleManifest } = await import('../../src/host/module-manifest.ts')
  const { readMemoryContextSnapshot, refreshMemoryContext } = await import('../../src/host/memory-context.ts')
  const id = 'ledger-cut', dir = fixture(id, source(id, { modules: ['module-data'] }))
  restoreModuleRules(dir)
  const data = join(dir, 'data'), assets = join(dir, 'assets')
  mkdirSync(assets)
  const paths = ['ledger.jsonl', '.ledger.json', 'general/note.md', 'projects/p/note.md']
  for (const path of paths) {
    mkdirSync(dirname(join(data, path)), { recursive: true })
    appendModuleLine(dir, 'data/' + path, 'untouched')
  }
  assert.equal(readMemoryLedgerProjection(dir).total, 0)
  appendMemoryLedger(dir, { type: 'fact', text: 'new' }, { sessionId: 'owner' })
  assert.equal(readMemoryLedgerProjection(dir).total, 1)
  assert.equal(readMemoryContextSnapshot(dir).revision, null)
  const snapshot = refreshMemoryContext(dir, { state: 'ready' }, { expectedRevision: null })
  assert.equal(readMemoryContextSnapshot(dir).revision, snapshot.revision)
  writeFileSync(join(assets, 'manifest.yml'), JSON.stringify({ checks: paths.map(path => ({ path: 'data/' + path, kind: 'file' })) }))
  assert.equal(runModuleManifest(dir, 'check').ok, true)
  assert.ok(previewModuleDataImport(dir, { moduleId: id, sourceDirectory: data, paths }).entries.every(entry => entry.state === 'skip'))
  for (const path of ['.memory/ledger.jsonl', '.memory/overview.md']) {
    assert.throws(() => appendModuleLine(dir, 'data/' + path, 'outside'))
    assert.throws(() => previewModuleDataImport(dir, { moduleId: id, sourceDirectory: data, paths: [path] }))
    assert.throws(() => moduleImportPreview(moduleRoot, [
      { path: 'module.yml', content: JSON.stringify(source(id)) },
      { path: 'Data/' + path, content: 'reserved' },
    ], { targetId: id, overwrite: true }))
    assert.throws(() => moduleImportPreview(moduleRoot, [
      { path: 'module.yml', content: JSON.stringify(source('nested-ledger')) },
      { path: 'data/' + path + '/note', content: 'reserved' },
    ], { targetId: 'nested-ledger' }))
  }
  writeFileSync(join(assets, 'manifest.yml'), JSON.stringify({ dirs: ['data/.memory/test'] }))
  assert.throws(() => runModuleManifest(dir, 'apply'))
  assert.equal(readMemoryLedgerProjection(dir).total, 1)
})

test('覆盖安装拒绝 data/ 内的链接', async () => {
  const id = 'data-link', dir = fixture(id)
  mkdirSync(join(moduleRoot, '..', 'outside-data-link'), { recursive: true })
  mkdirSync(join(dir, 'data'))
  symlinkSync(join(moduleRoot, '..', 'outside-data-link'), join(dir, 'data', 'linked'), 'junction')
  const files = [{ path: 'module.yml', content: JSON.stringify(source(id)) }]
  await assert.rejects(async () => {
    const preview = moduleImportPreview(moduleRoot, files, { targetId: id, overwrite: true })
    await installModulePackage(moduleRoot, files, { ...credentials(preview), overwrite: true })
  }, /链接|link/)
})
