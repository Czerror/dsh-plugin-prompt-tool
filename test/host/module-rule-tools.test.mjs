import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Document, parse } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { isolatedHome } from '../fixtures/host-harness.mjs'

const { moduleRoot } = isolatedHome('pt-module-rule-tools-')
const { resolveModuleToolTarget } = await import('../../src/runtime/module-tool-target.ts')
const { restoreModuleRules, readModuleDefinitionExport } = await import('../../src/host/module-slices.ts')
const { resolveModuleFacts } = await import('../../src/host/module-params.ts')
const { prepareCapabilities, selectCapabilities } = await import('../../src/runtime/capabilities/prepare-providers.ts')
const tick = () => new Promise(resolve => setImmediate(resolve))
const leaf = (id, text) => ({ id, kind: 'inject-text', config: { text } })
const original = {
  id: 'mixed', name: '完整规则', layer: 'pre-step', if: { scope: { audience: 'main' } },
  then: [{ if: { text: { subject: 'userMessage', keys: ['castle'] } }, then: [{ id: 'lore', kind: 'inject-text', config: {
    text: 'OLD', strategy: 'context-activation', position: 'after-all', order: 250, role: 'user',
    params: { keys: ['castle'], secondaryKeys: ['gate'], caseSensitive: true, selectiveLogic: 'AND_ALL',
      activation: { scan: 'history', scanDepth: 4, selective: true, sticky: 2 }, templateEvaluation: true,
      source: { format: 'sillytavern', original: { role: 2, position: 4 } }, custom: { untouched: true } },
  } }], else: [leaf('nested-else', 'NESTED')] }, { id: 'request', kind: 'request-params', patch: { maxTokens: 512 } }],
  else: [leaf('fallback', 'FALLBACK')],
}

async function setup(t, id, { late = false, rebuild = async () => {} } = {}) {
  const dir = join(moduleRoot, id), file = join(dir, 'module.yml')
  mkdirSync(dir, { recursive: true })
  const doc = new Document({ id, modules: [], rules: [original], configOrder: { mixed: 40 }, variables: { owner: 'KEEP', empty: '' }, customFuture: { keep: true } })
  doc.commentBefore = 'module comment'
  doc.getIn(['rules', 0, 'then', 0, 'then', 0, 'config', 'text'], true).comment = 'leaf comment'
  writeFileSync(file, doc.toString())
  restoreModuleRules(dir)
  const { registerModuleRuleTools } = await import('../../src/runtime/module-rule-tools.ts')
  const spec = { id, capabilities: [{ use: 'plugin.module-rules' }] }
  const [driver] = await prepareCapabilities(selectCapabilities(spec, resolveModuleFacts(spec, {}), []), moduleRoot)
  const root = new Context()
  await root.plugin(MemorySessionDataService)
  await root.plugin(SessionProjections)
  await root.plugin(SystemPrompt)
  await root.plugin(ToolRuntime)
  await root.plugin(NativeRegistry)
  t.after(() => root.fiber.dispose())
  const agent = { id: 'agent-' + id, session: { id: 'session-' + id, header: {} } }
  const scope = createScope(root, agent)
  agent.ctx = scope.ctx
  const targets = { ids: [id] }
  const host = { root: moduleRoot, target: (exec, moduleId) => resolveModuleToolTarget(exec, moduleRoot, () => targets.ids, moduleId), rebuild }
  const install = () => root.plugin(ctx => { ctx.provide('pt-module-rule-tools', { mount: context => registerModuleRuleTools(context, host) }) })
  const wrapper = scope.ctx.plugin({
    inject: driver.services,
    apply(ctx) {
      const dispose = driver.apply(ctx, driver.config, { agent })
      if (typeof dispose === 'function') ctx.effect(() => dispose)
    },
  })
  if (!late) { await install(); await tick() }
  let calls = 0
  const call = async (name, args = {}, signal = new AbortController().signal) => (await root.tools.execute({
    calls: [{ type: 'tool-call', id: 'call-' + ++calls, name, arguments: JSON.stringify(args) }], agent, signal,
  })).results[0].result
  const success = async (name, args) => { const result = await call(name, args); assert.equal(result.isError, false, JSON.stringify(result)); return result.value }
  return { root, scope, agent, targets, wrapper, install, call, success, file, dir, host }
}

test('具名规则从磁盘直接读写，装配校验使用同一正文', async () => {
  const id = 'named-source'
  const dir = join(moduleRoot, id)
  const rules = join(dir, 'rules')
  const file = join(rules, 'mixed.yml')
  mkdirSync(rules, { recursive: true })
  writeFileSync(file, new Document(original).toString())
  writeFileSync(join(rules, '_settings.yml'), 'module:\n  id: named-source\n  name: &label Old\n  description: *label\n  modules: []\nrules:\n  mixed:\n    order: 40\n')
  writeFileSync(join(rules, 'variables.yml'), '{}\n')
  const { readModuleRules, editModuleRuleContent } = await import('../../src/host/module-rules.ts')
  const { loadValidatedModuleDefinition } = await import('../../src/host/module-slices.ts')
  const body = parse(readFileSync(file, 'utf8'))
  body.name = '外部修改'
  writeFileSync(file, new Document(body).toString() + '# 保留作者注释\n')
  const before = readModuleRules(dir)
  const { writeModuleName } = await import('../../src/host/module-name.ts')
  assert.throws(() => writeModuleName(dir, { name: 'New', expectedModuleId: id, expectedRevision: before.definitionRevision }), { code: 'shared-alias' })
  assert.equal(readModuleRules(dir).definitionRevision, before.definitionRevision)
  assert.equal(before.rules[0].name, '外部修改')
  editModuleRuleContent(dir, { previousId: 'mixed', rule: { ...before.rules[0], name: '工作台修改' } }, before.revisions)
  assert.equal(parse(readFileSync(file, 'utf8')).name, '工作台修改')
  assert.match(readFileSync(file, 'utf8'), /保留作者注释/)
  assert.equal(parse(readModuleDefinitionExport(dir).text).rules[0].name, '工作台修改')
  assert.equal(fs.existsSync(join(dir, 'module.yml')), false)
  const settingsPath = join(rules, '_settings.yml')
  const source = readFileSync(settingsPath, 'utf8')
  for (const duplicate of ['rules: {}', 'extra: [{ key: a, "key": b }]', 'extra: { 1: a, 0x1: b }']) {
    writeFileSync(settingsPath, source + duplicate + '\n')
    assert.throws(() => readModuleRules(dir), { code: 'module-broken' })
  }
  const settings = parse(source)
  settings.rules.mixed.then = []
  writeFileSync(settingsPath, new Document(settings).toString())
  assert.deepEqual(readModuleRules(dir).rules[0].then, original.then)
  assert.equal(loadValidatedModuleDefinition(dir).rules[0].name, '工作台修改')
  writeFileSync(file, new Document({ ...body, then: [] }).toString())
  assert.deepEqual(readModuleRules(dir).rules[0].then, [])
  assert.throws(() => loadValidatedModuleDefinition(dir), /non-empty/)
})

test('替换同名模块后立即按新目录检查清单', async () => {
  const { createManifestCheckReader } = await import('../../src/host/module-manifest-check.ts')
  const dir = join(moduleRoot, 'manifest-source')
  const replacement = join(moduleRoot, 'manifest-replacement')
  for (const target of [dir, replacement]) {
    mkdirSync(join(target, 'assets'), { recursive: true })
    const manifest = join(target, 'assets', 'manifest.yml')
    writeFileSync(manifest, 'checks: [{ path: data/note.txt, kind: text }]\n')
    utimesSync(manifest, 1000, 1000)
  }
  mkdirSync(join(dir, 'data'))
  writeFileSync(join(dir, 'data', 'note.txt'), 'initial')
  const reader = createManifestCheckReader(moduleRoot)
  assert.equal(reader.read('manifest-source'), true)
  fs.renameSync(dir, join(moduleRoot, 'manifest-previous'))
  fs.renameSync(replacement, dir)
  assert.equal(reader.read('manifest-source'), false)
})

test('批量追加和改名保持具名规则的原有顺序', async () => {
  const { readModuleRules, editModuleRules } = await import('../../src/host/module-rules.ts')
  const id = 'append-order', dir = join(moduleRoot, id)
  const rule = key => ({ id: key, layer: 'pre-step', then: [leaf('inject', key)] })
  mkdirSync(dir)
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: [], rules: ['a', 'b'].map(rule) }))
  restoreModuleRules(dir)
  const save = edits => editModuleRules(dir, { expectedRevisions: readModuleRules(dir).revisions, edits })
  save(['toString', 'd'].map(key => ({ previousId: null, rule: rule(key) })))
  assert.deepEqual(readModuleRules(dir).rules.map(item => item.id), ['a', 'b', 'toString', 'd'])
  save([{ previousId: 'b', rule: rule('second') }])
  assert.deepEqual(readModuleRules(dir).rules.map(item => item.id), ['a', 'second', 'toString', 'd'])
})

test('模块声明的策略目录不能让外部策略通过导入和具名规则编辑', async () => {
  const { moduleImportPreview } = await import('../../src/host/module-package.ts')
  const { readModuleRules, editModuleRuleContent } = await import('../../src/host/module-rules.ts')
  const id = 'module-strategy'
  const dir = join(moduleRoot, id)
  const source = { id, modules: [], moduleConfigs: { 'rule-engine': { strategyDir: './strategies/' } } }
  const original = { id: 'greeting', then: [leaf('body', 'hello')] }
  const rule = structuredClone(original)
  rule.then[0].config.strategy = 'external'
  const content = JSON.stringify({ ...source, rules: [rule] })
  assert.throws(() => moduleImportPreview(moduleRoot, [{ path: 'module.yml', content }], {}), { code: 'rules-invalid' })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ ...source, rules: [original] }))
  restoreModuleRules(dir)
  const before = readModuleRules(dir)
  assert.throws(() => editModuleRuleContent(dir, { previousId: rule.id, rule }, before.revisions), { code: 'rules-invalid' })
  assert.deepEqual(readModuleRules(dir), before)
})

test('改名保留原正文注释，多文件提交失败不改动模块', async t => {
  const f = await setup(t, 'named-rename')
  const { readModuleRules, editModuleRules } = await import('../../src/host/module-rules.ts')
  const rules = join(f.dir, 'rules'), before = readModuleRules(f.dir)
  const originalPath = join(rules, 'mixed.yml')
  const authorText = readFileSync(originalPath, 'utf8') + '# 自写注释\n'
  writeFileSync(originalPath, authorText)
  mkdirSync(join(f.dir, 'data'))
  const privateFile = join(f.dir, 'data', 'private.bin')
  const unownedFile = join(rules, 'unowned.yml')
  const privateBytes = Buffer.alloc(20 * 1024 * 1024, 0x5a)
  writeFileSync(privateFile, privateBytes)
  const identity = statSync(privateFile, { bigint: true }).ino
  writeFileSync(unownedFile, 'unknown: keep\n')
  const request = { expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: { ...before.rules[0], id: 'renamed' } }] }
  const target = join(rules, 'renamed.yml')
  writeFileSync(target, 'reserved: true\n')
  assert.throws(() => editModuleRules(f.dir, request), { code: 'rules-conflict' })
  assert.equal(readFileSync(target, 'utf8'), 'reserved: true\n')
  assert.equal(readFileSync(originalPath, 'utf8'), authorText)
  assert.ok(readFileSync(privateFile).equals(privateBytes))
  assert.equal(readFileSync(unownedFile, 'utf8'), 'unknown: keep\n')
  fs.unlinkSync(target)
  editModuleRules(f.dir, request)
  assert.match(readFileSync(target, 'utf8'), /自写注释/)
  assert.equal(fs.existsSync(originalPath), false)
  assert.equal(statSync(privateFile, { bigint: true }).ino, identity)
  assert.ok(readFileSync(privateFile).equals(privateBytes))
  assert.equal(readFileSync(unownedFile, 'utf8'), 'unknown: keep\n')
})

test('规则工具完整往返：嵌套/else/来源参数和注释保留，开关与显式删除只作用目标规则', async t => {
  const rebuilt = []
  const f = await setup(t, 'roundtrip', { rebuild: async id => { rebuilt.push(id) } })
  const before = await f.success('read_rules', { moduleId: 'roundtrip' })
  assert.equal(before.moduleId, 'roundtrip')
  assert.deepEqual(before.rules, [original])
  assert.ok(before.meta.actions.some(action => action.kind === 'inject-text'))
  const changed = structuredClone(before.rules[0])
  changed.then[0].then[0].config.text = 'UPDATED'
  const exchange = readFileSync(f.file, 'utf8')
  const saved = await f.success('edit_rules', { moduleId: before.moduleId, expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: changed }] })
  assert.equal(saved.persisted, true)
  assert.equal(readFileSync(f.file, 'utf8'), exchange, '保存不能改写交换定义')
  const after = await f.success('read_rules', { moduleId: before.moduleId })
  assert.deepEqual(after.rules, [changed], '读取原始声明，不写回编译默认值或投影身份')
  const text = readModuleDefinitionExport(f.dir).text
  for (const comment of ['module comment', 'leaf comment']) assert.ok(text.includes(comment))
  assert.deepEqual(parse(text).configOrder, { mixed: 40 })
  assert.deepEqual(parse(text).variables, { owner: 'KEEP', empty: '' }, '规则保存不覆盖已有变量和空占位')
  assert.deepEqual(parse(text).customFuture, { keep: true })
  const disabled = await f.success('edit_rules', { moduleId: before.moduleId, expectedRevisions: after.revisions, edits: [{ previousId: 'mixed', rule: { ...changed, enabled: false }, settingsChanged: true }] })
  assert.equal(disabled.rules[0].enabled, false)
  const activated = await f.success('edit_rules', { moduleId: before.moduleId, expectedRevisions: disabled.revisions, activateRuleId: 'mixed' })
  assert.equal(activated.rules[0].enabled, true)
  const deleted = await f.success('edit_rules', { moduleId: before.moduleId, expectedRevisions: activated.revisions, edits: [{ previousId: 'mixed', rule: null }] })
  assert.deepEqual(deleted.rules, [])
  assert.equal(parse(readModuleDefinitionExport(f.dir).text).configOrder, undefined)
  assert.deepEqual(rebuilt, ['roundtrip', 'roundtrip', 'roundtrip', 'roundtrip'])
  const legacy = new Document({ id: 'roundtrip', modules: [], rules: [original], configOrder: { mixed: 40 } }, { version: '1.1' })
  legacy.directives.yaml.explicit = true
  const legacyDir = join(moduleRoot, 'legacy-copy')
  mkdirSync(legacyDir)
  legacy.set('id', 'legacy-copy')
  writeFileSync(join(legacyDir, 'module.yml'), legacy.toString())
  restoreModuleRules(legacyDir)
  const versioned = await f.success('read_rules', { moduleId: 'legacy-copy' })
  const renamed = { ...versioned.rules[0], name: 'yes' }
  await f.success('edit_rules', { moduleId: 'legacy-copy', expectedRevisions: versioned.revisions, edits: [{ previousId: 'mixed', rule: renamed }] })
  assert.deepEqual(parse(readModuleDefinitionExport(legacyDir).text).rules[0], renamed)
})

test('规则工具主语来自参数：不声明拒绝且候选只作提示，声明谁就读写谁、不动别的模块', async t => {
  const f = await setup(t, 'subject')
  const otherDir = join(moduleRoot, 'subject-other'), otherFile = join(otherDir, 'module.yml')
  mkdirSync(otherDir, { recursive: true })
  writeFileSync(otherFile, 'id: subject-other\nmodules: []\nrules: [{ id: body, then: [{ id: text, kind: inject-text, config: { text: OTHER } }] }]\n')
  restoreModuleRules(otherDir)
  const primaryBytes = readFileSync(f.file, 'utf8')
  f.targets.ids = ['subject', 'subject-other']

  const missing = await f.call('read_rules')
  assert.equal(missing.isError, true)
  assert.match(missing.error.message, /moduleId/)
  const blank = await f.call('read_rules', { moduleId: ' ' })
  assert.equal(blank.isError, true)
  assert.match(blank.error.message, /subject-other/, '空白目标仍拒绝并列出可选模块')
  assert.equal((await f.call('edit_rules', { expectedRevisions: {}, edits: [] })).isError, true)

  const declared = await f.success('read_rules', { moduleId: 'subject-other' })
  assert.equal(declared.moduleId, 'subject-other')
  assert.deepEqual(declared.rules.map(rule => rule.id), ['body'], '读的是声明模块自己的规则，不是装配记录首项')
  await f.success('edit_rules', {
    moduleId: 'subject-other', expectedRevisions: declared.revisions,
    edits: [{ previousId: 'body', rule: { ...declared.rules[0], then: [{ id: 'text', kind: 'inject-text', config: { text: 'OTHER-2' } }] } }],
  })
  assert.match(readModuleDefinitionExport(otherDir).text, /OTHER-2/)
  assert.equal(readFileSync(f.file, 'utf8'), primaryBytes, '声明了别的模块就不写本模块')
  assert.equal((await f.call('read_rules', { moduleId: 'no-such-module' })).isError, true, '不存在的 id 按存在性校验拒绝')
})

test('规则工具拒绝：不存在或未声明的模块、旧版本、未知字段、非法空 then 和取消均零提交', async t => {
  const f = await setup(t, 'reject')
  const before = await f.success('read_rules', { moduleId: 'reject' })
  const bytes = readFileSync(f.file, 'utf8')
  for (const request of [
    { moduleId: 'no-such-module', edits: [] },
    { expectedRevisions: {}, edits: [{ previousId: 'mixed', rule: original }] },
    { edits: [{ previousId: 'mixed', rule: { ...original, then: [] } }] },
    { expectedRevision: 'old', edits: [] },
    { edits: [], path: 'outside' },
    { refreshOnly: true, expectedRevisions: { unexpected: 'bad' } },
    { edits: [], expectedDefinitionRevision: before.definitionRevision },
    { refreshOnly: true, expectedDefinitionRevision: 'invalid' },
  ]) {
    const result = await f.call('edit_rules', { moduleId: before.moduleId, expectedRevisions: before.revisions, ...request })
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(readFileSync(f.file, 'utf8'), bytes)
  }
  assert.equal((await f.call('read_rules')).isError, true, '没有声明模块目标就不落到任何模块')
  const abort = new AbortController()
  abort.abort()
  assert.equal((await f.call('edit_rules', { moduleId: 'reject', expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: null }] }, abort.signal)).isError, true)
  assert.equal(readFileSync(f.file, 'utf8'), bytes)
  const saved = await f.success('edit_rules', { moduleId: 'reject', expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: { ...original, name: 'NEW' } }] })
  const current = readFileSync(f.file, 'utf8')
  assert.notDeepEqual(saved.revisions, before.revisions)
  assert.equal((await f.call('edit_rules', { moduleId: 'reject', expectedRevisions: before.revisions, refreshOnly: true })).isError, true)
  assert.equal((await f.call('edit_rules', { moduleId: 'reject', expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: original }] })).isError, true)
  assert.equal(readFileSync(f.file, 'utf8'), current)
  const { editModuleRuleContent, editModuleRules, readModuleRules } = await import('../../src/host/module-rules.ts')
  const second = { id: 'second', then: [leaf('second-text', 'SECOND')] }
  const secondGeneration = editModuleRules(f.dir, { expectedRevisions: saved.revisions, edits: [{ previousId: null, rule: second }] })
  const changedSecond = { ...second, then: [leaf('second-text', 'UPDATE')] }
  const settingsFile = join(f.dir, 'rules', '_settings.yml')
  const untouched = join(f.dir, 'rules', 'mixed.yml')
  const unrelated = readFileSync(untouched, 'utf8')
  writeFileSync(untouched, 'then: [')
  assert.throws(() => readModuleRules(f.dir), /mixed\.yml/)
  assert.throws(() => readModuleDefinitionExport(f.dir), /mixed\.yml/)
  let broken
  try {
    broken = editModuleRuleContent(f.dir, { previousId: second.id, rule: changedSecond }, secondGeneration.revisions)
    assert.equal(readFileSync(untouched, 'utf8'), 'then: [', '单条保存只用其他规则的原字节计算版本')
  } finally { writeFileSync(untouched, unrelated) }
  const settingsBytes = readFileSync(settingsFile, 'utf8')
  const member = join(f.dir, 'rules', 'second.yml')
  const originalMember = readFileSync(member, 'utf8')
  const times = statSync(member)
  writeFileSync(member, originalMember.replace('UPDATE', 'BROKEN'))
  utimesSync(member, times.atime, times.mtime)
  assert.notEqual(broken.definitionRevision, secondGeneration.definitionRevision)
  assert.throws(() => editModuleRuleContent(f.dir, { previousId: second.id, rule: changedSecond }, { rules: { second: broken.ruleRevision } }))
  assert.equal(readFileSync(settingsFile, 'utf8'), settingsBytes)
  assert.equal(readModuleRules(f.dir).rules.find(rule => rule.id === 'second').then[0].config.text, 'BROKEN')
})

test('规则工具边界：晚到服务挂载，刷新失败报告已保存，重试只发布，卸载后不可调用', async t => {
  let failures = true, refreshes = 0
  let generation
  const f = await setup(t, 'lifecycle', { late: true, rebuild: async (_id, expected) => {
    refreshes++
    generation = expected
    if (failures) throw new Error('refresh failed')
  } })
  assert.equal(f.root.tools.get('read_rules', f.agent), undefined)
  const provider = await f.install()
  await tick()
  const before = await f.success('read_rules', { moduleId: 'lifecycle' })
  const changed = { ...original, name: 'COMMITTED' }
  const pending = await f.success('edit_rules', { moduleId: before.moduleId, expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: changed }] })
  assert.equal(pending.persisted, true)
  assert.equal(pending.publicationPending, true)
  assert.equal(parse(readModuleDefinitionExport(f.dir).text).rules[0].name, 'COMMITTED')
  failures = false
  const bytes = readFileSync(f.file, 'utf8')
  const published = await f.success('edit_rules', { moduleId: before.moduleId, expectedRevisions: pending.revisions, refreshOnly: true })
  assert.equal(published.publicationPending, false)
  assert.equal(readFileSync(f.file, 'utf8'), bytes)
  assert.equal(refreshes, 2)
  assert.equal(generation, pending.definitionRevision, '旧调用也应将核对后的版本传给发布锁')

  const named = join(f.dir, 'rules', 'mixed.yml')
  fs.appendFileSync(named, '# 仅改注释\n')
  const commented = readFileSync(named)
  const latest = await f.success('read_rules', { moduleId: before.moduleId })
  assert.deepEqual(latest.revisions, pending.revisions)
  assert.notEqual(latest.definitionRevision, pending.definitionRevision)
  const retry = { moduleId: before.moduleId, expectedRevisions: latest.revisions, refreshOnly: true }
  assert.equal((await f.call('edit_rules', { ...retry, expectedDefinitionRevision: pending.definitionRevision })).isError, true)
  assert.equal(refreshes, 2)
  const current = { ...retry, expectedDefinitionRevision: latest.definitionRevision }
  assert.equal((await f.success('edit_rules', current)).publicationPending, false)
  assert.equal(generation, latest.definitionRevision)
  assert.deepEqual(readFileSync(named), commented)
  const { rulesConflict } = await import('../../src/host/module-write.ts')
  const conflict = t.mock.method(f.host, 'rebuild', async () => { throw rulesConflict('changed') })
  assert.equal((await f.call('edit_rules', current)).isError, true, '锁内版本冲突不返回已保存回执')
  conflict.mock.restore()
  await provider.dispose()
  await tick()
  assert.equal((await f.call('read_rules')).isError, true)
  await f.install()
  await tick()
  assert.equal(f.root.tools.getAll(f.agent).filter(tool => tool.name === 'read_rules').length, 1)
  await f.wrapper.dispose()
  await tick()
  assert.equal((await f.call('edit_rules', { moduleId: before.moduleId, expectedRevisions: pending.revisions, refreshOnly: true })).isError, true)
})
