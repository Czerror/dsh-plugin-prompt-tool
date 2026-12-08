import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { Document, parse } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { isolatedHome } from '../fixtures/host-harness.mjs'

const { moduleRoot } = isolatedHome('pt-module-rule-tools-')
const { resolveModuleToolTarget } = await import('../../src/host/module-tool-target.ts')
const { materializeModuleDefinition, exportModuleDefinitionText } = await import('../../src/host/module-slices.ts')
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
  materializeModuleDefinition(dir)
  const { registerModuleRuleTools } = await import('../../src/runtime/module-rule-tools.ts')
  const shell = await import('../../engine/module-rule-tools.mjs')
  const root = new Context()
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
  const wrapper = await scope.ctx.plugin(shell)
  if (!late) { await install(); await tick() }
  let calls = 0
  const call = async (name, args = {}, signal = new AbortController().signal) => (await root.tools.execute({
    calls: [{ type: 'tool-call', id: 'call-' + ++calls, name, arguments: JSON.stringify(args) }], agent, signal,
  })).results[0].result
  const success = async (name, args) => { const result = await call(name, args); assert.equal(result.isError, false, JSON.stringify(result)); return result.value }
  return { root, scope, agent, targets, wrapper, install, call, success, file, dir, host }
}

test('规则工具完整往返：嵌套/else/来源参数和注释保留，开关与显式删除只作用目标规则', async t => {
  const rebuilt = []
  const f = await setup(t, 'roundtrip', { rebuild: async id => { rebuilt.push(id) } })
  const before = await f.success('module_rules_read', { moduleId: 'roundtrip' })
  assert.equal(before.moduleId, 'roundtrip')
  assert.deepEqual(before.rules, [original])
  assert.ok(before.meta.actions.some(action => action.kind === 'inject-text'))
  const changed = structuredClone(before.rules[0])
  changed.then[0].then[0].config.text = 'UPDATED'
  const exchange = readFileSync(f.file, 'utf8')
  const saved = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: changed }] })
  assert.equal(saved.persisted, true)
  assert.equal(readFileSync(f.file, 'utf8'), exchange, '保存不能改写交换定义')
  const after = await f.success('module_rules_read', { moduleId: before.moduleId })
  assert.deepEqual(after.rules, [changed], '读取原始声明，不写回编译默认值或投影身份')
  const text = exportModuleDefinitionText(f.dir)
  for (const comment of ['module comment', 'leaf comment']) assert.ok(text.includes(comment))
  assert.deepEqual(parse(text).configOrder, { mixed: 40 })
  assert.deepEqual(parse(text).variables, { owner: 'KEEP', empty: '' }, '规则保存不覆盖已有变量和空占位')
  assert.deepEqual(parse(text).customFuture, { keep: true })
  const disabled = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: after.revisions, edits: [{ previousId: 'mixed', rule: { ...changed, enabled: false }, settingsChanged: true }] })
  assert.equal(disabled.rules[0].enabled, false)
  const activated = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: disabled.revisions, activateRuleId: 'mixed' })
  assert.equal(activated.rules[0].enabled, true)
  const deleted = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: activated.revisions, edits: [{ previousId: 'mixed', rule: null }] })
  assert.deepEqual(deleted.rules, [])
  assert.equal(parse(exportModuleDefinitionText(f.dir)).configOrder, undefined)
  assert.deepEqual(rebuilt, ['roundtrip', 'roundtrip', 'roundtrip', 'roundtrip'])
  // 1.1 的 yes 是布尔字面量；局部保存必须保留字符串含义。
  const legacy = new Document({ id: 'roundtrip', modules: [], rules: [original], configOrder: { mixed: 40 } }, { version: '1.1' })
  legacy.directives.yaml.explicit = true
  const legacyDir = join(moduleRoot, 'legacy-copy')
  mkdirSync(legacyDir)
  legacy.set('id', 'legacy-copy')
  writeFileSync(join(legacyDir, 'module.yml'), legacy.toString())
  materializeModuleDefinition(legacyDir)
  const versioned = await f.success('module_rules_read', { moduleId: 'legacy-copy' })
  const renamed = { ...versioned.rules[0], name: 'yes' }
  await f.success('module_rules_edit', { moduleId: 'legacy-copy', expectedRevisions: versioned.revisions, edits: [{ previousId: 'mixed', rule: renamed }] })
  assert.deepEqual(parse(exportModuleDefinitionText(legacyDir)).rules[0], renamed)
})

test('规则工具主语来自参数：不声明拒绝且候选只作提示，声明谁就读写谁、不动别的模块', async t => {
  const f = await setup(t, 'subject')
  const otherDir = join(moduleRoot, 'subject-other'), otherFile = join(otherDir, 'module.yml')
  mkdirSync(otherDir, { recursive: true })
  writeFileSync(otherFile, 'id: subject-other\nmodules: []\nrules: [{ id: body, then: [{ id: text, kind: inject-text, config: { text: OTHER } }] }]\n')
  materializeModuleDefinition(otherDir)
  const primaryBytes = readFileSync(f.file, 'utf8')
  // 装配记录里有两层：候选只进拒绝文案，首项绝不作为目标。
  f.targets.ids = ['subject', 'subject-other']

  const missing = await f.call('module_rules_read')
  assert.equal(missing.isError, true)
  assert.match(missing.error.message, /没有声明模块目标/)
  assert.match(missing.error.message, /subject-other/, '拒绝文案列出可选模块')
  assert.equal((await f.call('module_rules_edit', { expectedRevisions: {}, edits: [] })).isError, true)

  const declared = await f.success('module_rules_read', { moduleId: 'subject-other' })
  assert.equal(declared.moduleId, 'subject-other')
  assert.deepEqual(declared.rules.map(rule => rule.id), ['body'], '读的是声明模块自己的规则，不是装配记录首项')
  await f.success('module_rules_edit', {
    moduleId: 'subject-other', expectedRevisions: declared.revisions,
    edits: [{ previousId: 'body', rule: { ...declared.rules[0], then: [{ id: 'text', kind: 'inject-text', config: { text: 'OTHER-2' } }] } }],
  })
  assert.match(exportModuleDefinitionText(otherDir), /OTHER-2/)
  assert.equal(readFileSync(f.file, 'utf8'), primaryBytes, '声明了别的模块就不写本模块')
  assert.equal((await f.call('module_rules_read', { moduleId: 'no-such-module' })).isError, true, '不存在的 id 按存在性校验拒绝')
})

test('规则工具拒绝：不存在或未声明的模块、旧版本、未知字段、非法空 then 和取消均零提交', async t => {
  const f = await setup(t, 'reject')
  const before = await f.success('module_rules_read', { moduleId: 'reject' })
  const bytes = readFileSync(f.file, 'utf8')
  for (const request of [
    { moduleId: 'no-such-module', edits: [] },
    { expectedRevisions: {}, edits: [{ previousId: 'mixed', rule: original }] },
    { edits: [{ previousId: 'mixed', rule: { ...original, then: [] } }] },
    { expectedRevision: 'old', edits: [] },
    { edits: [], path: 'outside' },
    { refreshOnly: true, expectedRevisions: { unexpected: 'bad' } },
  ]) {
    const result = await f.call('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: before.revisions, ...request })
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(readFileSync(f.file, 'utf8'), bytes)
  }
  assert.equal((await f.call('module_rules_read')).isError, true, '没有声明模块目标就不落到任何模块')
  const abort = new AbortController()
  abort.abort()
  assert.equal((await f.call('module_rules_edit', { moduleId: 'reject', expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: null }] }, abort.signal)).isError, true)
  assert.equal(readFileSync(f.file, 'utf8'), bytes)
  const saved = await f.success('module_rules_edit', { moduleId: 'reject', expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: { ...original, name: 'NEW' } }] })
  const current = readFileSync(f.file, 'utf8')
  assert.notDeepEqual(saved.revisions, before.revisions)
  assert.equal((await f.call('module_rules_edit', { moduleId: 'reject', expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: original }] })).isError, true)
  assert.equal(readFileSync(f.file, 'utf8'), current)
  const { editModuleRuleContent, editModuleRules, readModuleRules } = await import('../../src/host/module-rules.ts')
  const second = { id: 'second', then: [leaf('second-text', 'SECOND')] }
  const secondGeneration = editModuleRules(f.dir, { expectedRevisions: saved.revisions, edits: [{ previousId: null, rule: second }] })
  const changedSecond = { ...second, then: [leaf('second-text', 'UPDATE')] }
  const { readModuleLocalCommit } = await import('../../src/host/module-local-state.ts')
  const commitFile = join(f.dir, 'rules', '_commit.json')
  const baseline = readModuleLocalCommit(f.dir)
  const baselinePointer = readFileSync(commitFile, 'utf8')
  const baselineFile = join(f.dir, 'rules', '.objects', JSON.parse(baselinePointer).base)
  const baselineText = readFileSync(baselineFile, 'utf8')
  writeFileSync(baselineFile, 'invalid baseline')
  try {
    assert.equal((await f.success('module_rules_read', { moduleId: 'reject' })).definitionRevision, saved.definitionRevision)
    assert.equal(parse(exportModuleDefinitionText(f.dir)).rules.length, 1)
    assert.throws(() => editModuleRuleContent(f.dir, { previousId: original.id, rule: original }, saved.revisions))
    assert.equal(readFileSync(commitFile, 'utf8'), baselinePointer)
    const damagedHead = JSON.parse(baselinePointer)
    damagedHead.previous = damagedHead.base
    writeFileSync(commitFile, JSON.stringify(damagedHead))
    assert.equal((await f.call('module_rules_read', { moduleId: 'reject' })).isError, true)
  } finally {
    writeFileSync(commitFile, baselinePointer)
    writeFileSync(baselineFile, baselineText)
  }
  const untouched = join(f.dir, 'rules', '.objects', baseline.members['mixed.yml'])
  const unrelated = readFileSync(untouched, 'utf8')
  writeFileSync(untouched, 'unrelated changed on disk')
  const originalRead = fs.readFileSync
  const originalStat = fs.lstatSync
  const hooks = [
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      assert.notEqual(String(file), untouched, '局部保存不读取另一条规则')
      return originalRead(file, ...args)
    }),
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      assert.notEqual(String(file), untouched, '局部保存不检查另一条规则的文件状态')
      return originalStat(file, ...args)
    }),
  ]
  syncBuiltinESMExports()
  let broken
  try { broken = editModuleRuleContent(f.dir, { previousId: second.id, rule: changedSecond }, secondGeneration.revisions) }
  finally {
    for (const hook of hooks) hook.mock.restore()
    syncBuiltinESMExports()
    writeFileSync(untouched, unrelated)
  }
  const commitBytes = readFileSync(commitFile, 'utf8')
  const member = join(f.dir, 'rules', '.objects', readModuleLocalCommit(f.dir).members['second.yml'])
  const originalMember = readFileSync(member, 'utf8')
  const times = statSync(member)
  writeFileSync(member, originalMember.replace('UPDATE', 'BROKEN'))
  utimesSync(member, times.atime, times.mtime)
  assert.notEqual(broken.definitionRevision, secondGeneration.definitionRevision)
  assert.throws(() => editModuleRuleContent(f.dir, { previousId: second.id, rule: changedSecond }, { rules: { second: broken.ruleRevision } }))
  assert.equal(readFileSync(commitFile, 'utf8'), commitBytes)
  assert.equal(readModuleRules(f.dir).definitionRevision, secondGeneration.definitionRevision)
})

test('规则工具边界：晚到服务挂载，刷新失败报告已保存，重试只发布，卸载后不可调用', async t => {
  let failures = true, refreshes = 0
  const f = await setup(t, 'lifecycle', { late: true, rebuild: async () => { refreshes++; if (failures) throw new Error('refresh failed') } })
  assert.equal(f.root.tools.get('module_rules_read', f.agent), undefined)
  const provider = await f.install()
  await tick()
  const before = await f.success('module_rules_read', { moduleId: 'lifecycle' })
  const changed = { ...original, name: 'COMMITTED' }
  const pending = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: before.revisions, edits: [{ previousId: 'mixed', rule: changed }] })
  assert.equal(pending.persisted, true)
  assert.equal(pending.publicationPending, true)
  assert.equal(parse(exportModuleDefinitionText(f.dir)).rules[0].name, 'COMMITTED')
  failures = false
  const bytes = readFileSync(f.file, 'utf8')
  const published = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: pending.revisions, refreshOnly: true })
  assert.equal(published.publicationPending, false)
  assert.equal(readFileSync(f.file, 'utf8'), bytes)
  assert.equal(refreshes, 2)
  await provider.dispose()
  await tick()
  assert.equal((await f.call('module_rules_read')).isError, true)
  await f.install()
  await tick()
  assert.equal(f.root.tools.getAll(f.agent).filter(tool => tool.name === 'module_rules_read').length, 1)
  await f.wrapper.dispose()
  await tick()
  assert.equal((await f.call('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: pending.revisions, refreshOnly: true })).isError, true)
})

test('具名 YAML 刷新保留旧同名文件与手改正文，并更新干净设置', async t => {
  const { refreshRuleYaml } = await import('../../src/host/module-rule-yaml.ts')
  const f = await setup(t, 'rule-yaml-refresh')
  const dir = join(f.dir, 'rules')
  const variables = join(dir, 'variables.yml'), body = join(dir, 'mixed.yml'), settings = join(dir, '_settings.yml')
  writeFileSync(variables, 'owner: LEGACY\n')
  const inspect = snapshot => Object.fromEntries(snapshot.files.map(({ name, status }) => [name, status]))
  assert.deepEqual(inspect(refreshRuleYaml(f.dir)), { 'mixed.yml': 'clean', '_settings.yml': 'clean', 'variables.yml': 'conflict' })
  assert.equal(parse(readFileSync(body, 'utf8')).name, original.name)
  const draft = readFileSync(body, 'utf8').replace(original.name, '手改草稿') + '# 作者注释\n'
  writeFileSync(body, draft)
  assert.equal(parse(exportModuleDefinitionText(f.dir)).rules[0].name, original.name)
  const before = await f.success('module_rules_read', { moduleId: 'rule-yaml-refresh' })
  const disabled = await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: before.revisions,
    edits: [{ previousId: 'mixed', rule: { ...original, enabled: false }, settingsChanged: true }] })
  const refreshed = refreshRuleYaml(f.dir)
  assert.equal(refreshed.definitionRevision, disabled.definitionRevision)
  assert.deepEqual(inspect(refreshed), { 'mixed.yml': 'modified', '_settings.yml': 'clean', 'variables.yml': 'conflict' })
  assert.deepEqual(parse(readFileSync(settings, 'utf8')), { rules: { mixed: { order: 40, enabled: false } }, variablesEnabled: true })
  assert.equal(readFileSync(body, 'utf8'), draft)
  assert.equal(readFileSync(variables, 'utf8'), 'owner: LEGACY\n')
  await f.success('module_rules_edit', { moduleId: before.moduleId, expectedRevisions: disabled.revisions,
    edits: [{ previousId: 'mixed', rule: { ...original, id: 'mixed-new', enabled: false } }] })
  assert.deepEqual(inspect(refreshRuleYaml(f.dir)), { 'mixed-new.yml': 'clean', '_settings.yml': 'clean',
    'variables.yml': 'conflict', 'mixed.yml': 'conflict' })
  assert.equal(readFileSync(body, 'utf8'), draft)
})

test('具名 YAML 应用先验证全选集合，并保留未选设置', async t => {
  const { applyRuleYaml } = await import('../../src/host/module-rule-yaml-apply.ts')
  const { refreshRuleYaml } = await import('../../src/host/module-rule-yaml.ts')
  const f = await setup(t, 'rule-yaml-apply')
  const initial = await f.success('module_rules_read', { moduleId: 'rule-yaml-apply' })
  await f.success('module_rules_edit', { moduleId: initial.moduleId, expectedRevisions: initial.revisions,
    edits: [{ previousId: 'mixed', rule: { ...original, enabled: false }, settingsChanged: true }] })
  const baseline = refreshRuleYaml(f.dir)
  const body = join(f.dir, 'rules', 'mixed.yml'), variables = join(f.dir, 'rules', 'variables.yml')
  const bodyDraft = readFileSync(body, 'utf8').replace(original.name, '文件编辑') + '# 保留格式\n'
  writeFileSync(body, bodyDraft)
  writeFileSync(variables, 'owner: 42\n')
  assert.throws(() => applyRuleYaml(f.dir, ['mixed.yml', 'variables.yml']), /variables\.yml/)
  assert.equal((await f.success('module_rules_read', { moduleId: 'rule-yaml-apply' })).definitionRevision, baseline.definitionRevision)
  writeFileSync(variables, 'owner: APPLIED\n')
  const saved = applyRuleYaml(f.dir, ['mixed.yml', 'variables.yml'])
  assert.equal(saved.changed, true)
  assert.equal(readFileSync(body, 'utf8'), bodyDraft)
  const committed = parse(exportModuleDefinitionText(f.dir))
  assert.equal(committed.rules[0].name, '文件编辑')
  assert.equal(committed.rules[0].enabled, false)
  assert.deepEqual(committed.variables, { owner: 'APPLIED' })
  const retried = applyRuleYaml(f.dir, ['mixed.yml', 'variables.yml'])
  assert.equal(retried.changed, false)
  assert.equal(retried.definitionRevision, saved.definitionRevision)
})
