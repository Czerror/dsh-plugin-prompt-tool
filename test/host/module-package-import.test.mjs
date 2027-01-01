import { test } from 'node:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { idlePublication, makeHostContext } from '../fixtures/host-harness.mjs'

const home = mkdtempSync(join(tmpdir(), 'pt-package-import-'))
process.env.DSH_HOME = home
const { registerSettingsBridge } = await import('../../src/runtime/settings-bridge.ts')
const { storageRootOf } = await import('../../src/host/paths.ts')
const bridgeDisposers = []

const PREFIX = '/api/prompt-tool/settings'
const PRESETS = join(storageRootOf(home), 'modules')

function makeHarness() {
  return makeHostContext({ effect: (fn) => { const dispose = fn(); if (dispose) bridgeDisposers.push(dispose) } })
}

function register() {
  const { ctx, handlers } = makeHarness()
  registerSettingsBridge(ctx, {
    ...idlePublication,
    models: () => ({ available: true, providers: [] }),
  })
  return handlers
}

function fakeReq(body) {
  const payload = Buffer.from(JSON.stringify(body))
  return {
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost' },
    [Symbol.asyncIterator]: async function* () {
      yield payload
    },
  }
}

function fakeRes() {
  let status = 0
  let body = ''
  return {
    writeHead(code) { status = code },
    end(payload) { body = payload },
    get status() { return status },
    get body() { return body },
  }
}

async function importPackage(body) {
  const handler = register().get(`${PREFIX}/import-module-package`)
  assert.ok(handler, '/import-module-package 端点应注册')
  const res = fakeRes()
  const request = { ...body, overwrite: true }
  await handler(fakeReq({ ...request, preview: true }), res)
  if (res.status === 200 && JSON.parse(res.body).value?.state === 'ready') {
    const { sourceDigest, previewRevision } = JSON.parse(res.body).value
    await handler(fakeReq({ ...request, expectedSourceDigest: sourceDigest, expectedPreviewRevision: previewRevision }), res)
  }
  return { status: res.status, payload: JSON.parse(res.body) }
}

function presetPackage(overrides = {}) {
  return {
    files: [
      { path: 'demo/module.yml', content: overrides.presetYml ?? 'id: demo\nmodules: []\nname: Demo 预设\n' },
      ...(overrides.files ?? []),
    ],
  }
}

test('准备期被改动即拒写：预览后源内容变化，旧凭据提交不得落盘', async () => {
  const handler = register().get(`${PREFIX}/import-module-package`)
  assert.ok(handler, '/import-module-package 端点应注册')
  const target = join(PRESETS, 'demo')

  const previewRes = fakeRes()
  await handler(fakeReq({ ...presetPackage({}), overwrite: true, preview: true }), previewRes)
  assert.equal(previewRes.status, 200, previewRes.body)
  const preview = JSON.parse(previewRes.body).value
  assert.equal(preview.state, 'ready')
  assert.ok(typeof preview.previewRevision === 'string' && preview.previewRevision.length > 0)

  const staleRes = fakeRes()
  await handler(fakeReq({
    ...presetPackage({ files: [{ path: 'demo/added-after-preview.txt', content: 'changed\n' }] }),
    overwrite: true,
    expectedSourceDigest: preview.sourceDigest,
    expectedPreviewRevision: preview.previewRevision,
  }), staleRes)

  assert.notEqual(staleRes.status, 200, `准备期已变仍应拒绝，实际 ${staleRes.body}`)
  const definition = join(target, 'module.yml')
  if (existsSync(definition)) {
    assert.doesNotMatch(readFileSync(definition, 'utf8'), /changed/, '被拒的提交不得改动目标定义')
  }
  assert.ok(!existsSync(join(target, 'added-after-preview.txt')), '被拒的提交不得写入新增文件')
})

test('装载窗口：暂存期间目标被外部改动即拒装，外部内容不被覆盖', async (t) => {
  const handler = register().get(`${PREFIX}/import-module-package`)
  assert.ok(handler, '/import-module-package 端点应注册')
  const target = join(PRESETS, 'window')
  const pack = (text) => ({
    files: [
      { path: 'window/module.yml', content: 'id: window\nmodules: []\nname: Window\nrules:\n  - id: live\n    then: [{ id: text, kind: inject-text, config: { text: INSTALLED } }]\n' },
      { path: 'window/keep.txt', content: text },
    ],
  })
  const first = fakeRes()
  await handler(fakeReq({ ...pack('v1\n'), overwrite: true, preview: true }), first)
  const seed = JSON.parse(first.body).value
  const install = fakeRes()
  await handler(fakeReq({ ...pack('v1\n'), overwrite: true, expectedSourceDigest: seed.sourceDigest, expectedPreviewRevision: seed.previewRevision }), install)
  assert.equal(install.status, 200, install.body)
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'v1\n')
  assert.match(readFileSync(join(target, 'rules', 'live.yml'), 'utf8'), /INSTALLED/)
  assert.match(readFileSync(join(target, 'rules', '_settings.yml'), 'utf8'), /live:/)
  assert.equal(readFileSync(join(target, 'rules', 'variables.yml'), 'utf8').trim(), '{}')
  assert.deepEqual(readdirSync(join(target, 'rules')).sort(), ['_settings.yml', 'live.yml', 'variables.yml'])
  assert.deepEqual(readdirSync(target).sort(), ['keep.txt', 'module.yml', 'rules'])

  const previewRes = fakeRes()
  await handler(fakeReq({ ...pack('v2\n'), overwrite: true, preview: true }), previewRes)
  const preview = JSON.parse(previewRes.body).value
  assert.equal(preview.state, 'ready')

  // 只能 mock 默认导出（CJS 对象）——ESM 命名空间的属性不可重定义。
  const fs = (await import('node:fs')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const real = fs.writeFileSync
  let injected = false
  t.mock.method(fs, 'writeFileSync', (path, ...rest) => {
    real(path, ...rest)
    if (!injected && typeof path === 'string' && path.endsWith('keep.txt')) {
      injected = true
      real(join(target, 'external.txt'), 'EXTERNAL\n')
    }
  })
  syncBuiltinESMExports()
  let res
  try {
    res = fakeRes()
    await handler(fakeReq({ ...pack('v2\n'), overwrite: true, expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision }), res)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }

  assert.ok(injected, '用例应命中暂存写盘窗口')
  assert.equal(res.status, 409, res.body)
  assert.equal(JSON.parse(res.body).code, 'module-preview-stale')
  assert.equal(readFileSync(join(target, 'external.txt'), 'utf8'), 'EXTERNAL\n', '窗口内的外部改动不得被清理或覆盖')
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'v1\n', '拒装时目标正文保持原字节')
})

test('importPresetPackage：路径穿越条目被明确拒绝，不落盘', async () => {
  for (const files of [
    [{ path: 'demo/../evil.yml', content: 'x' }],
    [{ path: 'C:/evil2.yml', content: 'y' }],
    [{ path: '/abs-evil.yml', content: 'z' }],
    [{ path: '\\abs-evil.yml', content: 'z' }],
  ]) {
    const { status, payload } = await importPackage(presetPackage({ files }))
    assert.equal(status, 400, `非法路径必须 fail closed：${files[0].path}`)
    assert.equal(payload.code, 'module-package-invalid')
    assert.match(payload.message, /非法|路径/)
  }
  const definition = JSON.stringify({ id: 'self-template', modules: [], rules: [{ id: 'rule', then: [
    { id: 'text', kind: 'inject-text', config: { templateFile: './module.yml', text: 'sample' } },
  ] }] })
  const self = await importPackage({ files: [{ path: 'module.yml', content: definition }] })
  assert.equal(self.status, 400, '交换定义不能作为运行模板')
  assert.equal(existsSync(join(PRESETS, 'self-template')), false)
  const { payload: composition } = await importPackage({ files: [{ path: 'module.yml',
    content: 'id: self-composition\ncomposition: ./module.yml\nrules: []\n' }] })
  assert.match(composition.message, /composition.*交换定义/)
  assert.equal(existsSync(join(PRESETS, 'self-composition')), false)
  assert.ok(!existsSync(join(PRESETS, 'evil.yml')), '穿越条目不得写到预设目录之外')
  assert.ok(!existsSync(join(PRESETS, 'demo', 'evil.yml')), '穿越条目不得写入预设目录')
  assert.ok(!existsSync(join(PRESETS, 'demo', 'evil2.yml')))
  assert.ok(!existsSync(join(PRESETS, 'demo', 'abs-evil.yml')))
})

test('预设、角色与世界书合并后按声明装配，报告引用最终规则', async () => {
  const { moduleImportPreview, installModulePackage } = await import('../../src/host/module-package.ts')
  const { loadValidatedModuleDefinition } = await import('../../src/host/module-slices.ts')
  const assets = [
    { path: 'preset.json', content: JSON.stringify({ prompts: [
      { identifier: 'lore-1', content: 'first {{char}}' },
      { identifier: 'mixed', content: '{{setvar::x::1}}{{setglobalvar::y::2}}bad' },
    ] }) },
    { path: 'card.json', content: JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Case', first_mes: 'hello' } }) },
    { path: 'lore.json', content: JSON.stringify({ entries: [{ uid: 1, key: ['case'], content: 'second', extensions: { position: 4 } }] }) },
  ]
  const preview = moduleImportPreview(PRESETS, assets, {})
  assert.ok('prepared' in preview)
  const { id } = await installModulePackage(PRESETS, assets, {
    expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision,
  })
  const { source, rules } = loadValidatedModuleDefinition(join(PRESETS, id))
  assert.deepEqual(source.capabilities?.map(row => row.use), [
    'plugin.rules', 'plugin.module-import', 'plugin.module-variables', 'plugin.custom-tools', 'plugin.module-rules', 'plugin.module-files',
  ])
  const report = preview.prepared.report
  const { evaluateTemplate } = await import('../../src/engine/template-evaluation.ts')
  assert.equal(evaluateTemplate(rules.find(rule => rule.id === 'lore-1').then[0].config.text, { module: source.variables }).text, 'first Case')
  assert.equal(rules.find(rule => rule.id === 'mixed').enabled, false)
  assert.equal(report.entries.find(entry => entry.sourceId === 'mixed').classification, 'unsupported')
  const lore = report.entries.find(entry => entry.sourceName === 'lore.json')
  assert.ok(lore.codes.includes('depth-collapsed'))
  assert.notEqual(lore.targetId, report.entries[0].targetId)
  assert.equal(rules.find(rule => rule.id === lore.targetId).then[0].config.text, 'second')
})

test('世界书递归开关在实际安装和混合导入后按来源生效', async () => {
  const { moduleImportPreview, installModulePackage } = await import('../../src/host/module-package.ts')
  const { prepareAssembly } = await import('../../src/runtime/capabilities/prepare-module.ts')
  const { selectContextActivation } = await import('../../src/engine/context-activation.ts')
  const book = (id, recursive_scanning) => ({ path: id + '.json', content: JSON.stringify({ recursive_scanning, entries: [
    { id: 1, keys: ['start'], content: id + '-next', role: 1 },
    { id: 2, keys: [id + '-next'], content: id + '-end', role: 1 },
    { id: 3, keys: [recursive_scanning ? 'plain-next' : 'recursive-next'], content: 'cross-book', role: 1 },
    { id: 4, keys: ['recursive-next'], content: id + '-delayed', role: 1, delay_until_recursion: true },
  ] }) })
  const activate = async files => {
    const preview = moduleImportPreview(PRESETS, files, {})
    const saved = await installModulePackage(PRESETS, files, {
      expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision,
    })
    const { rules } = await prepareAssembly(PRESETS, saved.id, () => true)
    const configs = rules.flatMap(rule => rule.actions.map(action => action.compiledConfig).filter(Boolean))
    const chosen = selectContextActivation(configs, {}, [{ role: 'user', content: [{ type: 'text', text: 'start' }] }])
    return { texts: [...chosen].flatMap(config => config.texts).sort(), report: preview.prepared.report, configs }
  }
  const on = book('recursive', true), off = book('plain', false)
  const recursive = await activate([on]), plain = await activate([off])
  assert.deepEqual(recursive.texts, ['recursive-delayed', 'recursive-end', 'recursive-next'])
  assert.deepEqual(plain.texts, ['plain-next'])
  const both = selectContextActivation([...recursive.configs, ...plain.configs], {},
    [{ role: 'user', content: [{ type: 'text', text: 'start' }] }])
  assert.deepEqual([...both].flatMap(config => config.texts).sort(), [...plain.texts, ...recursive.texts])
  const mixed = await activate([on, off, book('default')])
  assert.deepEqual(mixed.texts, ['default-next', 'plain-next', 'recursive-delayed', 'recursive-end', 'recursive-next'])
  assert.ok(mixed.report.summary.needsReview > 0)
  assert.ok(mixed.report.diagnostics.some(row => row.field === 'recursive_scanning'))
})

async function sessionVariables(t) {
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const ctx = new Context()
  const peer = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent-loop'))
  const load = name => import(pathToFileURL(peer.resolve('@deepseek-ai/dsh-' + name)).href)
  await ctx.use((await load('session-store')).default)
  await ctx.use(await load('session-persistence-jsonl'), { root: join(home, 'sessions'), compression: 'none' })
  for (const name of ['session-data-persisted', 'session-projection', 'token-meter']) await ctx.use((await load(name)).default)
  await ctx.use((await import('@deepseek-ai/dsh-storage')).default)
  ctx.provide('settings', {})
  await ctx.use(await import('@deepseek-ai/dsh-storage-json'), { root: join(home, 'storage') })
  await ctx.use(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' })
  const owner = await openSessionVariables(ctx.storageDomain)
  t.after(async () => { await owner.dispose(); await ctx.fiber.dispose() })
  return { ctx, owner }
}

test('世界书按展开正文递归，只有获准投递的会话变量按配套名单共享', async t => {
  const { moduleImportPreview, installModulePackage } = await import('../../src/host/module-package.ts')
  const { prepareAssembly } = await import('../../src/runtime/capabilities/prepare-module.ts')
  const { subscribeSessionVariables } = await import('../../src/host/session-variables.ts')
  const { createModuleVariableAdapter } = await import('../../src/runtime/module-variable-adapter.ts')
  const { readModuleVariables, editModuleVariables } = await import('../../src/host/module-variables.ts')
  const { runPreStepBatch } = await import('../../src/engine/executor.ts')
  const { createEpochPromotion } = await import('../../src/engine/compaction-epoch.ts')
  const { ctx, owner } = await sessionVariables(t)
  let writes = 0
  const unsubscribe = subscribeSessionVariables(() => { writes++ })
  t.after(unsubscribe)
  const book = JSON.stringify({ recursive_scanning: true, token_budget: 50, entries: [
    { id: 1, keys: ['{{runtime.get::key}}'], content: '{{incvar::counter}}{{runtime.get::body}}:{{session.get::old}}:{{getglobalvar::counter}}:{{getvar::old}}', role: 1, order: 100 },
    { id: 2, keys: ['finish'], content: '{{getvar::counter}}', role: 1, order: 200 },
    { id: 4, keys: ['{{getvar::fake}}', 'unwanted'], content: 'unexpected', role: 1, order: 300 },
    { id: 3, constant: true, content: '{{incvar::discarded}}' + 'x'.repeat(500), role: 1, order: 1 },
  ] })
  for (const id of ['writer', 'reader', 'other']) {
    const files = [{ path: id + '.json', content: book }]
    const preview = moduleImportPreview(PRESETS, files, {})
    await installModulePackage(PRESETS, files, { expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision })
  }
  const writer = join(PRESETS, 'writer'), reader = join(PRESETS, 'reader'), other = join(PRESETS, 'other')
  const group = (dir, variableGroup) => editModuleVariables(dir, { scope: 'module', variableGroup, expectedRevisions: readModuleVariables(dir).revisions })
  editModuleVariables(writer, { scope: 'global', changes: { counter: '50', fake: 'start' }, expectedRevisions: readModuleVariables(writer).revisions })
  const old = editModuleVariables(writer, { scope: 'module', changes: { old: 'native' }, expectedRevisions: readModuleVariables(writer).revisions })
  assert.notEqual(group(writer, 'writer, reader,reader').revisions.settings, old.revisions.settings)
  assert.throws(() => group(other, 'reader,writer'), /variableGroup/)
  group(other, 'reader,writer,other')
  const { rules } = await prepareAssembly(PRESETS, 'writer', () => true)
  const variableStore = createModuleVariableAdapter(PRESETS, { sessionVariables: () => owner, runtimeValue: (_, key) => key === 'key' ? 'start' : 'finish' })
  const configs = rules.flatMap(rule => rule.actions.map(action => action.compiledConfig).filter(Boolean)).map(config => ({ ...config, variableStore }))
  const agent = { status: 'running', session: { id: 's', snapshotEvents: () => [{ type: 'turn/start', seq: 0 }] } }
  const promotion = { main: createEpochPromotion([]), withSubagents: createEpochPromotion([]) }
  const run = (ruleActions = []) => runPreStepBatch({
    agent, payload: { signal: new AbortController().signal },
    decision: { kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: 'start' }] }] },
    sources: [{ sourceId: 'module:writer', configs, ctx, promotion, ruleActions }],
  })
  assert.equal((await run([{ id: 'reject', sequence: 10000, handler: () => ({ kind: 'reject' }) }])).kind, 'reject')
  await run([{ id: 'regroup', sequence: 10000, handler: (_, next) => { group(writer, 'writer,other'); return next() } }])
  assert.equal(writes, 0)
  assert.deepEqual(owner.read(writer, 's').variables, {})
  group(writer, 'reader,writer')
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await run()).messages.flatMap(message => message.content.map(block => block.text)).sort(), ['1', '1finish:native:50:', 'start'])
  }
  await owner.edit(writer, 's', { changes: { counter: '1' }, expectedRevision: owner.read(writer, 's').revision })
  assert.equal(writes, 1)
  assert.deepEqual(owner.read(writer, 's').variables, { counter: '1' })
  assert.deepEqual(owner.read(reader, 's').variables, {})
  assert.deepEqual(owner.read(writer, 'other-session').variables, {})
  assert.deepEqual(owner.read(other, 's').variables, {})
  await owner.edit(reader, 's', { changes: { 'story.phase': 'private' }, expectedRevision: null })
  group(reader, 'reader,writer')
  assert.deepEqual(owner.read(reader, 's').variables, { counter: '1' })
  await owner.edit(writer, 's', { changes: { 'story.phase': 'shared', counter: '2' }, expectedRevision: owner.read(writer, 's').revision })
  assert.deepEqual(owner.read(reader, 's').variables, { counter: '2', 'story.phase': 'shared' })
  group(reader, null)
  assert.deepEqual(owner.read(reader, 's').variables, { 'story.phase': 'private' })
})

test('世界书按投递顺序读取开场白写入的值，外层过滤剔除的消息不写变量', async t => {
  const { createDetachedSession } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const { createScope, scopeTarget } = await import('@deepseek-ai/dsh-scope')
  const { installPreStepCoordinator } = await import('../../src/runtime/pre-step-coordinator.ts')
  const { lastContextActivationDiagnostics } = await import('../../src/engine/context-activation.ts')
  const { createRuleRuntime } = await import('../../src/engine/rule-runtime.ts')
  const { compileRules } = await import('../../src/engine/rule-spec.ts')
  const { moduleImportPreview, installModulePackage } = await import('../../src/host/module-package.ts')
  const { createModuleVariableAdapter } = await import('../../src/runtime/module-variable-adapter.ts')
  const { ctx, owner } = await sessionVariables(t)
  const files = [{ path: 'greeting.json', content: JSON.stringify({
    first_mes: '{{setvar::x::new}}开场',
    character_book: { recursive_scanning: true, token_budget: 100, entries: [
      { id: 1, constant: true, content: '值={{getvar::x}}', role: 1 },
      { id: 2, constant: true, content: '{{getvar::x}}', role: 1 },
      { id: 3, constant: true, content: '次数={{incvar::count}}', role: 1 },
    ] },
  }) }]
  const preview = moduleImportPreview(PRESETS, files, {})
  const { id } = await installModulePackage(PRESETS, files, { expectedSourceDigest: preview.sourceDigest, expectedPreviewRevision: preview.previewRevision })
  const { rules, configOrder, contextActivationRecursive } = preview.prepared.spec
  const variableStore = createModuleVariableAdapter(PRESETS, { sessionVariables: () => owner })
  for (const coordinated of [false, true]) {
    if (coordinated) installPreStepCoordinator(ctx)
    const session = await createDetachedSession(ctx, { id: 'greeting-' + coordinated })
    session.append('turn/start', { turn: 1 })
    const agent = { id: session.id, session, status: 'running', options: {} }
    agent.ctx = createScope(ctx, agent, {}).ctx
    const runtime = createRuleRuntime(agent.ctx, { agent, variableStore })
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }]
    const run = async (options, selected = rules) => {
      const filter = { id: 'filter', then: [{ id: 'keep', kind: 'pre-step-filter', waterfallPosition: 'outermost', channelOrder: 1000, ...options }] }
      runtime.replace([{ moduleId: id, rules: compileRules([...selected, filter], { moduleId: id, configOrder, contextActivationRecursive }) }])
      const result = await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step',
        { agent, messages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
      return result.messages.flatMap(message => message.content.map(block => block.text))
    }
    try {
      const plain = { id: 'plain', then: [{ id: 'static', kind: 'inject-text', config: { text: '普通正文' } }] }
      assert.deepEqual(await run({ sources: ['user'] }, [plain]), ['hello'])
      assert.deepEqual(lastContextActivationDiagnostics(session).preStep.records.map(entry => entry.result), ['removed'])
      const opening = rules.filter(rule => rule.id === 'first-mes')
      assert.deepEqual(await run({ sources: ['user'], waterfallPosition: 'default' }, opening), ['hello'])
      assert.deepEqual(owner.read(join(PRESETS, id), session.id).variables, {})
      assert.deepEqual(await run({ sources: ['user'] }), ['hello'])
      assert.deepEqual(owner.read(join(PRESETS, id), session.id).variables, {})
      const write = { id: 'write', then: [{ id: 'only', kind: 'inject-text', config: {
        text: '{{session.local.add::only::1}}', params: { templateEvaluation: true },
      } }] }
      assert.deepEqual(await run({ sources: ['user'] }, [...opening, write]), ['hello'])
      assert.deepEqual(owner.read(join(PRESETS, id), session.id).variables, { only: '1' })
      assert.deepEqual(await run({ blockKinds: ['skill-catalog'] }), ['开场', '值=new', 'new', '次数=1', 'hello'])
      assert.deepEqual(owner.read(join(PRESETS, id), session.id).variables, { only: '1', x: 'new', count: '1' })
    } finally { runtime.dispose() }
  }
})

test('旧原生角色片段按已保存的层设置装配能力', async () => {
  const { moduleImportPreview } = await import('../../src/host/module-package.ts')
  const { prepareDefinition } = await import('../../src/runtime/capabilities/prepare-module.ts')
  const content = JSON.stringify({ id: 'native-fragment', rules: [], layerSettings: {
    'tool-pipeline': { mainToolMode: 'native' }, 'pre-step': { instructionHint: true },
  } })
  const preview = moduleImportPreview(PRESETS, [{ path: 'converted.yml', content }], { sourceKind: 'native-character' })
  assert.ok('prepared' in preview)
  const spec = preview.prepared.spec
  const { modules } = await prepareDefinition(PRESETS, spec.id, join(PRESETS, spec.id), spec)
  assert.equal(modules.find(row => row.use === 'plugin.presentation')?.config.mainMode, 'native')
  assert.equal(modules.find(row => row.use === 'plugin.instruction-hint')?.config.enabled, true)
})

test.after(() => {
  for (const dispose of bridgeDisposers) dispose()
  rmSync(home, { recursive: true, force: true })
})
