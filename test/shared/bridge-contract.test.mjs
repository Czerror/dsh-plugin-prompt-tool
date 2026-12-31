import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { idlePublication, fakeReq, fakeRes, handlerTable, isolatedHome, tempDir } from '../fixtures/host-harness.mjs'
const { home } = isolatedHome('pt-contract-')
process.env.DSH_HOME = home
const {
  BRIDGE_ENDPOINTS, SETTINGS_BRIDGE_PREFIX, MAX_BRIDGE_BODY_BYTES,
} = await import('../../src/shared/bridge-contract.ts')
const { registerSettingsBridge, mountSettingsRoutes } = await import('../../src/runtime/settings-bridge.ts')
const { bridgeTransaction } = await import('../../src/runtime/bridge-transaction.ts')
const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
const bridgeDisposers = []
test.after(() => {
  for (const dispose of bridgeDisposers) dispose()
})


function makeHarness(otherServices = {}, logger = undefined) {
  const table = handlerTable()
  const sctx = {
    on: () => () => {},
    settings: {
      describe: () => [],
    },
    webServer: { register: table.register },
    agents: {
      list: () => [],
      get: (id) => id === 'live-session' ? { id } : undefined,
    },
    tools: {
      schemas: () => [{ name: 'bash', description: '运行命令' }],
      ...otherServices.tools,
    },
    get: (name) => otherServices[name],
    effect: (fn) => { const dispose = fn(); if (dispose) bridgeDisposers.push(dispose) },
  }
  const ctx = { inject: (_deps, cb) => cb(sctx), ...(logger === undefined ? {} : { logger }) }
  return { ctx, handlers: table.handlers }
}

function register(bridgeDeps = {}) {
  const { ctx, handlers } = makeHarness()
  registerSettingsBridge(ctx, {
    ...idlePublication,
    models: () => ({ available: true, providers: ['deepseek-official'] }),
    ...bridgeDeps,
  })
  return handlers
}

function txReq({ method = 'POST', remoteAddress = '127.0.0.1', headers = { host: '127.0.0.1' }, chunks = [] } = {}) {
  return {
    method,
    headers,
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield Buffer.from(chunk) },
  }
}

function txRes() {
  const state = { status: undefined, body: '', writes: 0 }
  return {
    state,
    writeHead(status) { state.status = status; state.writes += 1 },
    end(payload) { if (payload !== undefined) state.body += payload },
  }
}

function txDeps(overrides = {}) {
  return { editDir: () => 'module-dir', ...overrides }
}

const txJson = (res) => JSON.parse(res.state.body)

async function scanEveryBridgePath(makeRequest) {
  const handlers = register()
  const paths = Object.values(BRIDGE_ENDPOINTS)
  const seen = []
  for (const path of paths) {
    const full = SETTINGS_BRIDGE_PREFIX + path
    const handler = handlers.get(full)
    assert.ok(handler, `${full} 未注册`)
    const res = fakeRes()
    await handler(makeRequest(), res)
    seen.push([full, res.status, JSON.parse(res.body)])
  }
  assert.equal(seen.length, Object.keys(BRIDGE_ENDPOINTS).length,
    `扫描 ${seen.length} 条路径，路径表 ${Object.keys(BRIDGE_ENDPOINTS).length} 条`)
  return seen
}

test('导入上限内的模块及重名副本都能通过工作台读取规则', async () => {
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { resolveRequestedModuleDir } = await import('../../src/host/config-store.ts')
  const handlers = register({ moduleDirectory: id => resolveRequestedModuleDir(userModulesDir(), id) })
  const call = async (endpoint, body, subject, status = 200) => {
    const res = fakeRes()
    await handlers.get(SETTINGS_BRIDGE_PREFIX + endpoint)(fakeReq({ body, headers: subject ? { 'x-module-id': subject } : {} }), res)
    assert.equal(res.status, status, res.body)
    return JSON.parse(res.body).value
  }
  const targetId = 'a'.repeat(128)
  const files = [{ path: 'module.yml', content: 'id: sample\nname: Sample\nmodules: []\nrules: []\n' }]
  const { sourceDigest, previewRevision } = await call(BRIDGE_ENDPOINTS.importModulePackage, { files, targetId, preview: true })
  const { id } = await call(BRIDGE_ENDPOINTS.importModulePackage, { files, targetId, expectedSourceDigest: sourceDigest, expectedPreviewRevision: previewRevision })
  assert.equal(id, targetId)
  const ids = new Set([id])
  for (let i = 0; i < 2; i++) ids.add((await call(BRIDGE_ENDPOINTS.moduleDuplicate, { id })).id)
  assert.equal(ids.size, 3)
  for (const subject of ids) {
    const rules = await call(BRIDGE_ENDPOINTS.rules, { expectedModuleId: subject }, subject)
    assert.deepEqual(rules.rules, [])
  }
  await call(BRIDGE_ENDPOINTS.importModulePackage, { files, targetId: id + 'a', preview: true }, undefined, 400)
  await call(BRIDGE_ENDPOINTS.rules, { expectedModuleId: id + 'a' }, id + 'a', 400)
})

test('参数请求声明的模块不存在时，拒绝读写和重试，保留全局配置', async () => {
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { resolveRequestedModuleDir } = await import('../../src/host/config-store.ts')
  const handler = register({ moduleDirectory: id => resolveRequestedModuleDir(userModulesDir(), id) })
    .get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.paramOverrides)
  const request = async (body, headers = {}) => {
    const res = fakeRes()
    await handler(fakeReq({ body, headers }), res)
    return JSON.parse(res.body)
  }
  const before = await request({})
  assert.equal(before.ok, true)
  for (const body of [{}, { overrides: { gitBashEnabled: false } }, { refreshOnly: true }]) {
    assert.equal((await request(body, { 'x-module-id': 'missing-module' })).code, 'module-dir-unavailable')
  }
  assert.deepEqual(await request({}), before)
})

test('契约：桥事务超过 32 MiB 上限回 413，且不进入 handler', async () => {
  let handled = 0
  const oversized = Buffer.alloc(MAX_BRIDGE_BODY_BYTES + 1, 0x20)
  const res = txRes()
  await bridgeTransaction({ handle: () => { handled += 1 } }, txDeps())(txReq({ chunks: [oversized] }), res)
  assert.equal(res.state.status, 413)
  assert.equal(txJson(res).code, 'bridge-body-too-large')
  assert.equal(handled, 0)
})

test('契约：桥事务的 body 两态——json 解析空体、none 不消费请求流', async () => {
  let jsonRecord
  const json = txRes()
  await bridgeTransaction({ body: 'json', handle: (tx) => { jsonRecord = tx.record; tx.write(400, { ok: false, code: 'field-missing' }) } }, txDeps())(txReq(), json)
  assert.deepEqual(jsonRecord, {})
  assert.equal(json.state.status, 400)

  let defaultRecord
  const fallback = txRes()
  await bridgeTransaction({ handle: (tx) => { defaultRecord = tx.record; tx.write(200, { ok: true, value: {} }) } }, txDeps())(txReq(), fallback)
  assert.deepEqual(defaultRecord, {})
  assert.equal(fallback.state.status, 200)

  let noneRecord, readByTransaction = false
  const none = txRes()
  const req = txReq({ chunks: ['not json at all'] })
  const originalIterator = req[Symbol.asyncIterator].bind(req)
  req[Symbol.asyncIterator] = () => { readByTransaction = true; return originalIterator() }
  await bridgeTransaction({ body: 'none', handle: (tx) => { noneRecord = tx.record; tx.write(200, { ok: true, value: {} }) } }, txDeps())(req, none)
  assert.deepEqual(noneRecord, {})
  assert.equal(none.state.status, 200)
  assert.equal(readByTransaction, false, 'body:none 不得消费请求流')
})

test('契约：桥事务不为 handler 兜底成功——静默 500、抛错 500、已写过则不再补写', async () => {
  const silent = txRes()
  await bridgeTransaction({ handle: () => {} }, txDeps())(txReq({ chunks: ['{}'] }), silent)
  assert.equal(silent.state.status, 500)
  assert.equal(txJson(silent).code, 'bridge-handler-silent')

  const failed = txRes()
  await bridgeTransaction({ handle: () => { throw new Error('boom') } }, txDeps())(txReq({ chunks: ['{}'] }), failed)
  assert.equal(failed.state.status, 500)
  assert.equal(txJson(failed).code, 'bridge-handler-failed')

  const wroteThenThrew = txRes()
  await bridgeTransaction({ handle: (tx) => { tx.write(409, { ok: false, code: 'x' }); throw new Error('after write') } }, txDeps())(txReq({ chunks: ['{}'] }), wroteThenThrew)
  assert.equal(wroteThenThrew.state.status, 409)
  assert.equal(wroteThenThrew.state.writes, 1)
})

test('契约：moduleName 主语安全与 rules 非正文紧凑保存的写前拒绝', async () => {
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const subjectDir = join(userModulesDir(), 'module-name-subject')
  mkdirSync(subjectDir, { recursive: true })
  writeFileSync(join(subjectDir, 'module.yml'), 'id: module-name-subject\nname: 原名\nmodules: []\nrules: []\n', 'utf8')
  restoreModuleRules(subjectDir)
  const handlers = register({
    moduleDirectory: (id) => id === 'module-name-subject' ? subjectDir : '',
    schedulePublication: () => { throw new Error('refresh unavailable') },
  })
  const path = SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.moduleName
  const missing = fakeRes()
  await handlers.get(path)(fakeReq({ body: {}, headers: {} }), missing)
  assert.equal(missing.status, 400)
  assert.equal(JSON.parse(missing.body).code, 'module-dir-unavailable')
  const conflict = fakeRes()
  await handlers.get(path)(fakeReq({ body: { name: '新名', expectedRevision: '0'.repeat(64), expectedModuleId: 'other' }, headers: { 'x-module-id': 'module-name-subject' } }), conflict)
  assert.equal(conflict.status, 400)
  assert.equal(JSON.parse(conflict.body).code, 'module-subject-conflict')
  const readonly = fakeRes()
  const readonlyHandlers = register({ moduleDirectory: () => join(tmpdir(), 'pt-module-name-readonly') })
  await readonlyHandlers.get(path)(fakeReq({ body: { name: '新名', expectedRevision: '0'.repeat(64), expectedModuleId: 'module-name-subject' }, headers: { 'x-module-id': 'module-name-subject' } }), readonly)
  assert.equal(readonly.status, 403)
  assert.equal(JSON.parse(readonly.body).code, 'module-readonly')
  const read = fakeRes()
  await handlers.get(path)(fakeReq({ body: {}, headers: { 'x-module-id': 'module-name-subject' } }), read)
  assert.equal(read.status, 200)
  const initial = JSON.parse(read.body).value
  assert.equal(initial.name, '原名')
  const saved = fakeRes()
  await handlers.get(path)(fakeReq({ body: { name: '新名', expectedRevision: initial.revision, expectedModuleId: 'module-name-subject' }, headers: { 'x-module-id': 'module-name-subject' } }), saved)
  assert.equal(saved.status, 200, '运行刷新失败不能伪报名称未保存')
  assert.equal(JSON.parse(saved.body).value.persisted, true)
  assert.match(JSON.parse(saved.body).value.publicationError, /refresh unavailable/)
  const again = fakeRes()
  await handlers.get(path)(fakeReq({ body: {}, headers: { 'x-module-id': 'module-name-subject' } }), again)
  assert.equal(JSON.parse(again.body).value.name, '新名')
  const stale = fakeRes()
  await handlers.get(path)(fakeReq({ body: { name: '过期写入', expectedRevision: initial.revision, expectedModuleId: 'module-name-subject' }, headers: { 'x-module-id': 'module-name-subject' } }), stale)
  assert.equal(stale.status, 409)
  assert.equal(JSON.parse(stale.body).code, 'module-name-conflict')
  const definitionFile = join(subjectDir, 'module.yml')
  const invalidFormat = fakeRes()
  writeFileSync(definitionFile, 'id: module-name-subject\nname: external\nmodules: []\nrules: []\nlayerSettings: []\n')
  await handlers.get(path)(fakeReq({ body: {}, headers: { 'x-module-id': 'module-name-subject' } }), invalidFormat)
  assert.equal(invalidFormat.status, 200, '已安装模块格式门只读取具名设置')
  assert.equal(JSON.parse(invalidFormat.body).value.name, '新名')

  const rulesDir = join(userModulesDir(), 'compact-rejection')
  mkdirSync(rulesDir, { recursive: true })
  const rulesFile = join(rulesDir, 'module.yml')
  const rules = ['keep', 'other'].map(id => ({ id, then: [{ id: 'text', kind: 'inject-text', config: { text: id.toUpperCase() } }] }))
  writeFileSync(rulesFile, JSON.stringify({ id: 'compact-rejection', modules: [], rules }))
  restoreModuleRules(rulesDir)
  writeFileSync(rulesFile, 'id: compact-rejection\nmodules: []\n')
  let publications = 0
  let effectiveGeneration, publicationFailure, failScheduling = true
  const rulesHandler = register({
    moduleDirectory: () => rulesDir,
    schedulePublication: id => {
      assert.equal(id, 'compact-rejection')
      publications++
      if (failScheduling) throw new Error('rules refresh unavailable')
      publicationFailure = undefined
    },
    refresh: (id, generation) => {
      assert.equal(id, 'compact-rejection')
      publications++
      effectiveGeneration = generation
      publicationFailure = undefined
    },
    publicationFailures: () => publicationFailure === undefined ? [] : [{ moduleId: 'compact-rejection', message: publicationFailure, at: 0 }],
    moduleGenerations: () => [{ agentId: 'agent-a', generation: effectiveGeneration }],
  }).get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.rules)
  const headers = { 'x-module-id': 'compact-rejection' }
  const rulesRead = fakeRes()
  await rulesHandler(fakeReq({ body: { expectedModuleId: 'compact-rejection' }, headers }), rulesRead)
  assert.equal(rulesRead.status, 200)
  const initialRules = JSON.parse(rulesRead.body).value
  effectiveGeneration = initialRules.definitionRevision
  assert.deepEqual(initialRules.rules.map(rule => rule.id), ['keep', 'other'], '清单声明与具名正文可独立读回')
  const namedRule = join(rulesDir, 'rules', 'keep.yml')
  const rulesBytes = readFileSync(namedRule)
  const rejected = fakeRes()
  await rulesHandler(fakeReq({ body: {
    expectedModuleId: 'compact-rejection', compactEdit: true,
    expectedRevisions: initialRules.revisions,
    edits: [{ previousId: 'keep', rule: null }],
  }, headers }), rejected)
  assert.deepEqual(readFileSync(namedRule), rulesBytes, '拒绝 compactEdit 删除时具名文件保持原样')
  assert.equal(publications, 0, '拒绝 compactEdit 删除时不得安排发布')
  assert.equal(rejected.status, 400)
  assert.equal(JSON.parse(rejected.body).code, 'rules-invalid')

  const otherRule = join(rulesDir, 'rules', 'other.yml')
  writeFileSync(otherRule, JSON.stringify({ ...rules[1], name: '保存前手改其他规则' }))
  const edited = fakeRes()
  await rulesHandler(fakeReq({ body: {
    expectedModuleId: 'compact-rejection', compactEdit: true,
    expectedRevisions: initialRules.revisions,
    edits: [{ previousId: 'keep', rule: { ...initialRules.rules[0], name: 'NEW' } }],
  }, headers }), edited)
  assert.equal(edited.status, 200, edited.body)
  const receipt = JSON.parse(edited.body).value
  assert.equal(receipt.persisted, true)
  assert.equal(receipt.rule.name, 'NEW')
  const reopened = fakeRes()
  await rulesHandler(fakeReq({ body: { expectedModuleId: 'compact-rejection' }, headers }), reopened)
  const afterSave = JSON.parse(reopened.body).value
  assert.equal(afterSave.rules[1].name, '保存前手改其他规则')
  assert.equal(afterSave.definitionRevision, receipt.definitionRevision)
  assert.equal(receipt.publicationPending, true)
  assert.notEqual(receipt.definitionRevision, initialRules.definitionRevision)
  assert.deepEqual(receipt.effectiveGenerations, [{ agentId: 'agent-a', generation: initialRules.definitionRevision }])
  const retry = async expectedDefinitionRevision => {
    const response = fakeRes()
    await rulesHandler(fakeReq({ body: { expectedModuleId: 'compact-rejection', refreshOnly: true, expectedDefinitionRevision }, headers }), response)
    return response
  }
  assert.equal((await retry(initialRules.definitionRevision)).status, 409)
  assert.equal(publications, 1, '旧代凭据不能启动发布')
  const refreshed = await retry(receipt.definitionRevision)
  assert.equal(refreshed.status, 200, refreshed.body)
  const resumed = JSON.parse(refreshed.body).value
  assert.equal(resumed.rules[0].name, 'NEW', '重试发布现有磁盘定义')
  assert.equal(resumed.definitionRevision, receipt.definitionRevision, '配装和紧凑保存使用同一版本')
  assert.equal(resumed.publicationPending, false)
  assert.deepEqual(resumed.effectiveGenerations, [{ agentId: 'agent-a', generation: resumed.definitionRevision }])

  failScheduling = false
  const queued = fakeRes()
  await rulesHandler(fakeReq({ body: {
    expectedModuleId: 'compact-rejection', compactEdit: true,
    expectedRevisions: resumed.revisions,
    edits: [{ previousId: 'keep', rule: { ...resumed.rules[0], name: 'QUEUED' } }],
  }, headers }), queued)
  assert.equal(queued.status, 200, queued.body)
  const queuedReceipt = JSON.parse(queued.body).value
  assert.equal(queuedReceipt.persisted, true)
  assert.equal(queuedReceipt.publicationPending, undefined, '已入队不等于发布失败')
  assert.deepEqual(queuedReceipt.effectiveGenerations, resumed.effectiveGenerations, '回执先于 Agent 配装')
  publicationFailure = '后台配装失败'
  const failedRead = fakeRes()
  await rulesHandler(fakeReq({ body: { expectedModuleId: 'compact-rejection' }, headers }), failedRead)
  const failed = JSON.parse(failedRead.body).value
  assert.equal(failed.rules[0].name, queuedReceipt.rule.name)
  assert.equal(failed.definitionRevision, queuedReceipt.definitionRevision)
  assert.equal(failed.publicationError, publicationFailure)
  assert.equal(failed.publicationPending, true)
  const beforeRetry = publications
  const peerText = readFileSync(otherRule, 'utf8')
  writeFileSync(otherRule, peerText + '\n# 保存后只改注释\n')
  assert.equal((await retry(queuedReceipt.definitionRevision)).status, 409, '整体版本覆盖非目标规则，旧回执不能发布新内容')
  assert.equal(publications, beforeRetry, '过期回执不能重新发布')

  const { commitModuleDefinition, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const current = loadModuleDefinition(rulesDir)
  current.doc.set('name', 'Updated module metadata')
  commitModuleDefinition(current, current.doc)
  const settingsFile = join(rulesDir, 'rules', '_settings.yml')
  assert.match(readFileSync(settingsFile, 'utf8'), /Updated module metadata/)
  writeFileSync(settingsFile, 'module: [')
  const invalid = fakeRes()
  await rulesHandler(fakeReq({ body: { expectedModuleId: 'compact-rejection' }, headers }), invalid)
  assert.equal(invalid.status, 400, invalid.body)
  const writeThroughFallback = fakeRes()
  await rulesHandler(fakeReq({ body: {
    expectedModuleId: 'compact-rejection', compactEdit: true, expectedRevisions: failed.revisions,
    edits: [{ previousId: 'keep', rule: { ...failed.rules[0], name: 'SHOULD NOT SAVE' } }],
  }, headers }), writeThroughFallback)
  assert.equal(writeThroughFallback.status, 400, writeThroughFallback.body)
  assert.equal(readFileSync(settingsFile, 'utf8'), 'module: [')
})

test('共享记忆：启用模块即记录，暂停状态跨项目和会话保留', async t => {
  const { startRuleAgent } = await import('../fixtures/live-rule-agent.mjs')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const { openSoulKnowledge } = await import('../../src/host/soul-knowledge.ts')
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const cwd = tempDir('pt-project-'), other = tempDir('pt-other-')
  const { ctx, agent } = await startRuleAgent(t, cwd)
  await ctx.use((await import('@deepseek-ai/dsh-storage')).default)
  await ctx.use(await import('@deepseek-ai/dsh-storage-json'), { root: join(home, 'storage') })
  await ctx.use(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' })
  let loadSession = () => undefined
  const open = () => openSoulKnowledge(ctx.storageDomain, async id => loadSession(id))
  let owner = await open()
  t.after(() => owner.dispose())
  const id = 'memory-fixture', dir = join(userModulesDir(), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: memory-fixture\ncapabilities:\n  - use: plugin.soul-ledger\nrules: []\n')
  restoreModuleRules(dir)
  const bridge = makeHarness({ agents: ctx.agents, sessions: ctx.sessions })
  let available = true
  let rejectAtCommit = false
  registerSettingsBridge(bridge.ctx, { ...idlePublication, knowledge: () => owner, moduleDirectory: subject =>
    subject === id && available && !(rejectAtCommit && owner.bindingState(dir) === 'bound') ? dir : '' })
  const handle = bridge.handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.soulKnowledge)
  assert.ok(handle, '用户界面需要共享记忆入口')
  const sessionId = agent.session.id
  const request = async body => {
    const res = fakeRes()
    await handle(fakeReq({ body: { expectedModuleId: id, sessionId, ...body }, headers: { 'x-module-id': id } }), res)
    return JSON.parse(res.body)
  }
  const send = (text, session = agent.session) => session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  send('before')
  const initial = await request({ action: 'status' })
  assert.equal(initial.ok, true, initial.message)
  assert.deepEqual(initial.value, { revision: initial.value.revision, initialized: false, enabled: false })
  const enable = { action: 'enable', expectedRevision: initial.value.revision }
  const toggle = async (enabled, sessionId) => {
    const res = fakeRes()
    const handler = bridge.handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.moduleEnable)
    await handler(fakeReq({ body: { id, enabled, sessionId } }), res)
    return JSON.parse(res.body)
  }
  const { enabledModuleIds } = await import('../../src/host/config-store.ts')
  const isEnabled = () => enabledModuleIds(userModulesDir()).includes(id)
  assert.equal((await toggle(true)).ok, false, '首次记录需要真实主会话')
  assert.equal(isEnabled(), false)
  assert.equal((await toggle(false, sessionId)).ok, false)
  assert.equal((await toggle(true, { sessionId })).ok, false)
  for (const change of [{ action: 'bind', root: other }, { action: 'project', projectDirectory: other },
    { root: other }, { projectDirectory: other }, { expectedRevision: 'invalid' }]) {
    assert.equal((await request({ ...enable, ...change })).code, 'bridge-request-invalid')
  }
  assert.equal((await request({ ...enable, sessionId: 'not-current' })).ok, false)
  const { agent: child } = await ctx.agents.create({ sessionId: 'child', meta: { delegationDepth: 1 }, agentOptions: { provider: 'local', model: 'fixture' } })
  assert.equal((await request({ action: 'status', sessionId: child.session.id })).ok, false)
  assert.equal((await toggle(true, child.session.id)).ok, false)
  assert.equal((await toggle(true, sessionId)).ok, false, '不能核实会话界线时不得启用')
  loadSession = id => { available = false; return ctx.sessions.get(id) }
  assert.equal((await toggle(true, sessionId)).ok, false, '核实界线期间模块不可用，不得提交启用')
  assert.equal(isEnabled(), false)
  assert.equal(owner.status(dir).state, 'unbound')
  available = true
  loadSession = id => ctx.sessions.get(id)
  assert.equal((await request(enable)).ok, false, '记录操作不能单独启用模块')
  assert.equal((await toggle(true, 'not-current')).ok, false)
  rejectAtCommit = true
  assert.equal((await toggle(true, sessionId)).ok, false, '落盘期间模块退出时不能发布授权')
  assert.equal(owner.bindingState(dir), 'unbound')
  assert.equal(isEnabled(), false)
  rejectAtCommit = false
  let changes = 0
  const release = owner.onChange(() => { changes++ })
  const attempts = await Promise.all([toggle(true, sessionId), toggle(true, sessionId)])
  release()
  assert.ok(attempts.every(result => result.ok), '重复启用幂等')
  assert.equal(changes, 1, '并发启用仅初始化一次记忆')
  assert.equal(isEnabled(), true)
  assert.equal((await request({ action: 'status' })).value.enabled, true)
  assert.equal((await request({ action: 'status' })).value.initialized, true)
  const observe = async text => { const event = send(text); await owner.observe(dir, sessionId); return event }
  const initialBinding = owner.status(dir).binding
  const stopWatching = owner.onChange(() => { changes++ })
  const first = await observe('first')
  stopWatching()
  assert.equal(changes, 1, '没有新账时，真实用户输入不发布持久状态变更')
  assert.deepEqual(owner.status(dir).binding, initialBinding)
  assert.equal(initialBinding.participants, undefined, '启用时不存会话参与清单')
  const visible = await owner.withEvidence([{ directory: dir, sessionId, search: true }], undefined, () => owner.sources(dir, sessionId))
  assert.equal(visible.state, 'ready')
  assert.deepEqual(visible.histories.map(row => row.seqs), [[first.seq]], '只采集启用后的新消息')
  const registered = await owner.manage(dir, { action: 'sources', moduleId: id }, sessionId, new AbortController().signal)
  assert.deepEqual(registered.histories, [], '临时搜索结果不得出现在已登记的来源列表中')
  assert.deepEqual(registered.registrations, [])
  const { appendSoulLedger } = await import('../../src/host/soul-ledger.ts')
  const signal = new AbortController().signal
  const record = async (id, operation) => owner.record(dir, id, operation, origin => appendSoulLedger(dir,
    { type: 'fact', text: operation }, { sessionId: id, origin, signal }), signal)
  await observe('linked')
  const formal = await record(sessionId, 'approved')
  assert.equal(owner.status(dir).binding.participants, undefined, '写账只登记正式来源，不保存会话授权副本')
  const { agent: next } = await ctx.agents.create({ sessionId: 'next', meta: { cwd: other }, agentOptions: { provider: 'local', model: 'fixture' } })
  const nextId = next.session.id
  send('preexisting', next.session)
  await owner.dispose()
  owner = await open()
  const afterRestart = await request({ action: 'status', sessionId: nextId })
  assert.equal(afterRestart.value.enabled, true)
  assert.equal((await request({ action: 'disable', expectedRevision: afterRestart.value.revision })).ok, false, '不能复用其他会话的版本')
  const search = await owner.withEvidence([{ directory: dir, sessionId: nextId, search: true }], signal, () => owner.sources(dir, nextId))
  assert.deepEqual(search.histories, [], '跨会话搜索不返回已关联或未关联的原始对话')
  const evidence = await owner.withEvidence([{ directory: dir, sessionId: nextId, sessionIds: [sessionId] }], signal, () => owner.sources(dir, nextId))
  assert.deepEqual(evidence.histories.map(row => row.id), [formal.reference.sourceId])
  const readFromNext = () => owner.withMemory([{ directory: dir, sessionId: nextId }], signal, () => owner.records(dir, nextId))
  assert.deepEqual((await readFromNext()).map(row => row.entryId), [formal.reference.entryId])
  await owner.observe(dir, nextId)
  const disabled = await request({ action: 'disable', sessionId: nextId, expectedRevision: afterRestart.value.revision })
  assert.equal(disabled.value.enabled, false)
  assert.equal((await toggle(false)).ok, true)
  assert.equal((await toggle(true, sessionId)).ok, true)
  assert.equal((await request({ action: 'status', sessionId: nextId })).value.enabled, false, '重新开启模块不得取消已选择的暂停')
  const skipped = send('disabled', next.session)
  const selection = { moduleId: id, sessionId: nextId, seqs: [skipped.seq] }
  await assert.rejects(owner.manage(dir, { ...selection, action: 'source-preview' }, nextId, signal))
  await assert.rejects(owner.manage(dir, { ...selection, action: 'source-confirm', expectedRevision: owner.status(dir, nextId).revision }, nextId, signal))
  assert.deepEqual((await readFromNext()).map(row => row.entryId), [formal.reference.entryId])
  assert.equal((await request({ action: 'enable', sessionId: nextId, expectedRevision: afterRestart.value.revision })).ok, false)
  const enabled = await request({ action: 'enable', sessionId: nextId, expectedRevision: disabled.value.revision })
  assert.equal(enabled.value.enabled, true)
  const current = send('after enabling', next.session)
  await owner.observe(dir, nextId, current.seq)
  const restored = await record(nextId, 'after-restart')
  assert.equal(restored.reference.seq, current.seq)
  const historiesAfter = owner.status(dir).binding.histories.filter(row => row.sessionId === nextId)
  assert.deepEqual(historiesAfter.map(row => row.seqs), [[current.seq]], '重开和启用不追溯装配前或停用期间的消息')
  assert.deepEqual((await readFromNext()).map(row => row.entryId), [formal.reference.entryId, restored.reference.entryId])
  await owner.manage(dir, { moduleId: id, action: 'revoke', sourceId: formal.reference.sourceId, expectedRevision: owner.status(dir, nextId).revision }, nextId, signal)
  assert.deepEqual((await readFromNext()).map(row => row.entryId), [restored.reference.entryId])
})

test('契约：全部桥路径拒绝非 loopback，无一条绕过事务', async () => {
  const scanned = await scanEveryBridgePath(() => fakeReq({ body: {}, remoteAddress: '203.0.113.1' }))
  for (const [path, status, payload] of scanned) {
    assert.equal(status, 403, `${path} 必须拒绝非 loopback`)
    assert.equal(payload.ok, false, `${path} 拒绝载荷必须 ok:false`)
    assert.equal(payload.code, 'settings-not-exposed', `${path} 拒绝码必须与设置桥同源`)
  }
})

test('契约：全部桥路径只收 POST 且拒绝跨站 Origin', async () => {
  for (const [path, status] of await scanEveryBridgePath(() => fakeReq({ body: {}, method: 'GET' }))) {
    assert.equal(status, 405, `${path} 必须只收 POST`)
  }
  for (const [path, status] of await scanEveryBridgePath(() => fakeReq({ body: {}, headers: { origin: 'https://example.com' } }))) {
    assert.equal(status, 403, `${path} 必须拒绝跨站 Origin`)
  }
})

test('契约：JSON 端点拒绝未知字段——400 bridge-request-invalid', async () => {
  const handlers = register()
  const handler = handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.models)
  assert.ok(handler, '/models 端点未注册')
  const res = fakeRes()
  await handler(fakeReq({ body: { refresh: true, extra: true } }), res)
  assert.equal(res.status, 400)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.code, 'bridge-request-invalid')
  assert.match(payload.message, /extra/, '错误消息点名多余字段')
})

test('进程规则按需更新模型缓存和客户端槽位，撤销后不再响应', async t => {
  const { default: Llm, LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const { createClientHooks } = await import('../../src/runtime/client-hooks.ts')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { listAdvertisedModels, refreshModelReasoning } = await import('../../src/runtime/models.ts')
  const { compileRules } = await import('../../src/engine/rule-spec.ts')
  const clientHooks = createClientHooks()
  const web = await startActivityWeb(t, clientHooks)
  const { host, baseUrl, requests } = web
  await host.use(Llm)
  let version = 'first'
  class Listing extends LlmAdapter {
    async listModels(provider) { return [{ provider, id: version, name: version }] }
    async resolveModel(provider, id) { return { provider, id, name: id, reasoning: { efforts: [{ id: version, name: version }] } } }
  }
  host.llm.registerAdapter(['sample'], new Listing())
  const view = async () => [(await listAdvertisedModels(host)).sample[0], (await refreshModelReasoning(host, 'sample', 'stable')).efforts[0].id]
  const moduleRoot = tempDir('pt-optional-hooks-'), id = 'controls', dir = join(moduleRoot, id)
  const hooks = [
    { capability: 'command/executed', value: true },
    { capability: 'tool.call.annotation', value: { toolName: 'read', label: 'source' } },
    { capability: 'permission.confirmation.content', value: { preset: 'custom', text: 'scope' } },
  ]
  const makeRule = entries => ({ id: 'events', executionScope: 'process',
    then: entries.map((item, i) => ({ id: 'control-' + i, kind: 'host-control', ...item })) })
  assert.throws(() => compileRules([makeRule([{ ...hooks[1], value: { ...hooks[1].value, extra: true } }])]), /invalid value/)
  for (const capability of ['llm/models-updated', 'command/executed']) {
    assert.throws(() => compileRules([makeRule([{ capability: [capability], value: true }])]), /unsupported host-control/)
  }
  const rule = makeRule([...hooks, { capability: 'llm/models-updated', value: true }])
  mkdirSync(dir)
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['rule-engine'], rules: [rule] }))
  restoreModuleRules(dir)
  let enabled = []
  const runtime = createAgentAssembly(host, { moduleRoot, enabledModules: () => enabled, clientHooks })
  await runtime.settled()
  let current
  const hub = await mountActivityClient(t, baseUrl, value => { current = value })
  t.after(() => hub.dispose())
  await t.waitFor(() => assert.deepEqual(current, []))
  const release = hub.hold('session-1')
  await t.waitFor(() => assert.equal(requests.streams, 2))
  await t.waitFor(() => assert.equal(requests.open.size, 1))
  assert.deepEqual(await view(), ['first', 'first'])
  version = 'second'
  host.emit('llm/models-updated', 'sample')
  assert.deepEqual(await view(), ['first', 'first'])
  enabled = [id]
  await runtime.refresh()
  await t.waitFor(() => assert.deepEqual(current, hooks))
  assert.equal(requests.open.size, 1, '进程配置与会话活动共用连接')
  await web.bridge.dispose()
  const gap = host.webServer.register({ kind: 'exact', path: web.stream, handler(_req, res) { res.writeHead(404); res.end() } })
  await t.waitFor(() => assert.equal(requests.streams, 3), { timeout: 2500 })
  assert.deepEqual(current, [])
  await gap()
  await web.mountBridge()
  await t.waitFor(() => assert.deepEqual(current, hooks), { timeout: 2500 })
  release()
  host.emit('llm/models-updated', 'sample')
  assert.deepEqual(await view(), ['second', 'second'])
  enabled = []
  await runtime.refresh()
  await t.waitFor(() => assert.deepEqual(current, []))
  version = 'third'
  host.emit('llm/models-updated', 'sample')
  assert.deepEqual(await view(), ['second', 'second'])
})

async function startActivityWeb(t, clientHooks) {
  const { Context } = await import('@deepseek-ai/cordis')
  const { Peer } = await import('@deepseek-ai/dsh-client-connection')
  const { default: WebServer } = await import('@deepseek-ai/dsh-host-webserver')
  const { SESSION_ACTIVITIES_SERVICE } = await import('../../src/engine/service-names.ts')
  const { SESSION_ACTIVITIES_STREAM_PATH } = await import('../../src/shared/session-activities.ts')
  const { installSessionActivities, createPushSessionActivityProducer } = await import('../../src/runtime/session-activities.ts')

  const host = new Context()
  t.after(() => host.fiber.dispose())
  await host.use(WebServer, { host: '127.0.0.1', port: 0 })
  const peer = new Peer(host, { principal: { kind: 'owner' } })
  host.on('webserver/authorize', () => ({ kind: 'allow', peer }))
  const stream = SETTINGS_BRIDGE_PREFIX + SESSION_ACTIVITIES_STREAM_PATH
  const stop = SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.sessionActivityStop
  const baseUrl = 'http://127.0.0.1:' + host.webServer.port
  const requests = { streams: 0, open: new Set() }
  host.on('webserver/request', (req, res, dispatch) => {
    if (req.headers.accept === 'text/event-stream') {
      requests.streams++
      requests.open.add(res)
      res.once('close', () => requests.open.delete(res))
    }
    return dispatch()
  })

  let service
  const mount = items => host.use({ apply(ctx) {
    const current = installSessionActivities(ctx)
    service = current
    ctx.provide(SESSION_ACTIVITIES_SERVICE, current)
    const producer = createPushSessionActivityProducer({ id: 'jobs' })
    producer.set('session-1', items)
    ctx.effect(() => current.registerProducer(producer.producer))
  } })
  const mountBridge = () => host.use({ apply(ctx) {
    registerSettingsBridge(ctx, { ...idlePublication, clientHooks, models: () => ({ available: true, providers: [] }) })
  } })
  const bridge = await mountBridge()
  return { host, bridge, mountBridge, mount, service: () => service, baseUrl, stream, stop, requests }
}

test('注册冲突撤回本次已挂载的路由，保留原入口并可重新挂载', async t => {
  const { host, baseUrl } = await startActivityWeb(t)
  const { createBridgeRuntime } = await import('../../src/runtime/bridge-runtime.ts')
  const runtime = createBridgeRuntime(idlePublication)
  const path = SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.templates
  const release = host.webServer.register({ kind: 'exact', path, handler: (_req, res) => res.end('owner') })
  assert.throws(() => mountSettingsRoutes(host, runtime), /duplicate/)
  assert.equal(await (await fetch(baseUrl + path)).text(), 'owner')
  release()
  const unmount = mountSettingsRoutes(host, runtime)
  unmount()
  t.after(mountSettingsRoutes(host, runtime))
  const response = await fetch(baseUrl + path, { method: 'POST' })
  assert.equal((await response.json()).ok, true)
})

test('模块目录扫描失败时刷新返回错误，只有空目录返回空列表', async t => {
  process.env.DSH_HOME = tempDir('pt-meta-')
  t.after(() => { process.env.DSH_HOME = home })
  const { host, baseUrl } = await startActivityWeb(t)
  const { createBridgeRuntime } = await import('../../src/runtime/bridge-runtime.ts')
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const runtime = createBridgeRuntime(idlePublication)
  t.after(mountSettingsRoutes(host, runtime))
  const refresh = () => fetch(baseUrl + SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.meta, { method: 'POST' })
  const root = userModulesDir()
  mkdirSync(root, { recursive: true })
  const empty = await refresh()
  assert.deepEqual((await empty.json()).value.meta.modules, [])
  renameSync(root, root + '-moved')
  const response = await refresh()
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'meta-unavailable')
})

test('启用表不可读时，紧凑保存仍确认写盘，旧版发布重试仍报告版本冲突', async t => {
  process.env.DSH_HOME = tempDir('pt-rule-retry-')
  t.after(() => { process.env.DSH_HOME = home })
  const { host, baseUrl } = await startActivityWeb(t)
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { createBridgeRuntime } = await import('../../src/runtime/bridge-runtime.ts')
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { enableTablePath, enabledModuleIds, resolveRequestedModuleDir } = await import('../../src/host/config-store.ts')
  const { readModuleRules } = await import('../../src/host/module-rules.ts')
  const root = userModulesDir(), id = 'retry-target', dir = join(root, id)
  const rule = { id: 'one', then: [{ id: 'text', kind: 'inject-text', config: { text: 'one' } }] }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['rule-engine'], rules: [rule] }))
  restoreModuleRules(dir)
  const before = readModuleRules(dir)
  const assembly = createAgentAssembly(host, { moduleRoot: root, enabledModules: source => enabledModuleIds(root, source) })
  const runtime = createBridgeRuntime({ moduleDirectory: subject => resolveRequestedModuleDir(root, subject),
    moduleGenerations: assembly.moduleGenerations, scheduleRuleAdoption: assembly.adoptAtNextRequest, refresh: assembly.refresh, schedulePublication: assembly.schedule })
  t.after(mountSettingsRoutes(host, runtime))
  const request = body => fetch(baseUrl + SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.rules, {
    method: 'POST', headers: { 'x-module-id': id, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedModuleId: id, ...body }), signal: AbortSignal.timeout(3000),
  })
  writeFileSync(enableTablePath(root), 'schemaVersion: 3\nenabled: [')
  const saved = await request({ compactEdit: true, expectedRevisions: before.revisions,
    edits: [{ previousId: rule.id, rule: { ...rule, name: 'saved' } }] })
  assert.equal(saved.status, 200)
  const { value } = await saved.json()
  assert.equal(value.persisted, true)
  assert.equal(value.publicationPending, true)
  const current = readModuleRules(dir)
  assert.equal(current.rules[0].name, 'saved')
  assert.equal(current.definitionRevision, value.definitionRevision)
  const retry = await request({ refreshOnly: true, expectedDefinitionRevision: before.definitionRevision })
  assert.equal(retry.status, 409)
  const conflict = await retry.json()
  assert.equal(conflict.code, 'rules-conflict')
  assert.equal(conflict.definitionRevision, current.definitionRevision)
  assert.deepEqual(readModuleRules(dir), current)
})

async function variableEditors(id) {
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { readModuleRules } = await import('../../src/host/module-rules.ts')
  const { createVariablesDraft, emptyModuleVariables, readVariablesDraft, saveVariableRows, variableRow } = await import('../../src/client/data/module-variables.ts')
  const dir = join(userModulesDir(), id)
  mkdirSync(dir, { recursive: true })
  const rule = { id: 'alpha', then: [{ id: 'text', kind: 'inject-text', config: { text: 'test' } }] }
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['rule-engine'], rules: [rule] }))
  restoreModuleRules(dir)
  const handler = register({ moduleDirectory: () => dir }).get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.moduleVariables)
  const request = async body => {
    const res = fakeRes()
    await handler(fakeReq({ body, headers: { 'x-module-id': id } }), res)
    return JSON.parse(res.body)
  }
  const open = () => {
    const rules = readModuleRules(dir)
    const draft = createVariablesDraft('module')
    draft.baseline = emptyModuleVariables()
    const save = (values, enabled) => saveVariableRows(id, draft, Object.entries(values).map(([key, value]) => variableRow(key, value)),
      enabled, request, key => key, rules)
    return { save, rules, reload: () => readVariablesDraft(id, draft, request, key => key, true) }
  }
  return { dir, rule, open, read: async () => (await request({ scope: 'module', expectedModuleId: id })).value.module }
}

test('未声明变量的旧草稿不能凭规则版本覆盖另一窗口新增的值', async () => {
  const { open, read } = await variableEditors('variables-first-write')
  const stale = open()
  await open().save({ X: 'other' }, true)
  await assert.rejects(stale.save({}, false), { code: 'module-variables-conflict' })
  await assert.rejects(stale.save({ Y: 'local' }, false), { code: 'module-variables-conflict' })
  assert.deepEqual(await read(), { X: 'other' })
})

test('规则开关被外部修改后，重读未声明的变量仍可首次保存', async () => {
  const { editModuleRules, readModuleRules } = await import('../../src/host/module-rules.ts')
  const { open, dir, rule, read } = await variableEditors('variables-reload')
  const { save, rules, reload } = open()
  editModuleRules(dir, { expectedRevisions: rules.revisions,
    edits: [{ previousId: rule.id, rule: { ...rule, enabled: false }, settingsChanged: true }] })
  await assert.rejects(save({ X: 'local' }, false), { code: 'module-variables-conflict' })
  await reload()
  await save({ X: 'new' }, false)
  assert.deepEqual(await read(), { X: 'new' })
  assert.equal(readModuleRules(dir).rules[0].enabled, false)
})

test('首次同时写入变量值和开关后可以继续更新规则', async () => {
  const { editModuleRules } = await import('../../src/host/module-rules.ts')
  const { open, dir, rule } = await variableEditors('variables-both')
  const { save, rules } = open()
  await save({ X: 'new' }, false)
  const saved = editModuleRules(dir, { expectedRevisions: { settings: rules.revisions.settings, rules: rules.revisions.rules },
    edits: [{ previousId: rule.id, rule: { ...rule, enabled: false }, settingsChanged: true }] })
  assert.equal(saved.rules[0].enabled, false)
})

test('旧模块只为启用的委派补齐目标，移除工具配置后再保存不补回', async () => {
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { readModuleCapabilities } = await import('../../src/host/module-capabilities.ts')
  const id = 'legacy-delegate', dir = join(userModulesDir(), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['module-rule-tools'] }))
  restoreModuleRules(dir)
  const handlers = register({ moduleDirectory: () => dir })
  const request = async (endpoint, body) => {
    const res = fakeRes()
    await handlers.get(SETTINGS_BRIDGE_PREFIX + endpoint)(fakeReq({ body: { expectedModuleId: id, ...body }, headers: { 'x-module-id': id } }), res)
    assert.equal(res.status, 200, res.body)
    return JSON.parse(res.body).value
  }
  const delegate = { id: 'read_alias', description: 'read', parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
    execute: { kind: 'delegate', tool: 'module_read' } }
  const save = (enabled, expectedRevision) => request(BRIDGE_ENDPOINTS.customTools, { customTools: [{ ...delegate, enabled }], expectedRevision })
  const disabled = await save(false)
  assert.deepEqual(readModuleCapabilities(dir).modules, ['module-rule-tools', 'tool-config-engine'])
  const active = await save(true, disabled.revision)
  const stopped = await save(false, active.revision)
  assert.deepEqual(readModuleCapabilities(dir).modules, ['module-rule-tools', 'tool-config-engine', 'module-file-tools'])
  await request(BRIDGE_ENDPOINTS.moduleCapability, { action: 'remove', capabilityId: 'tool-config-engine' })
  await save(true, stopped.revision)
  const { modules, capabilities } = readModuleCapabilities(dir)
  assert.deepEqual(modules, ['module-rule-tools', 'module-file-tools'])
  assert.ok(!capabilities.some(row => row.use === 'plugin.custom-tools'))
})

test('能力和工具替换校验各自版本，发布重试不重复写入', async t => {
  const { host, baseUrl } = await startActivityWeb(t)
  const { createBridgeRuntime } = await import('../../src/runtime/bridge-runtime.ts')
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { resolveRequestedModuleDir } = await import('../../src/host/config-store.ts')
  const id = 'capability-subject'
  const dir = join(userModulesDir(), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: [] }))
  restoreModuleRules(dir)
  const runtime = createBridgeRuntime({ ...idlePublication, moduleDirectory: subject => resolveRequestedModuleDir(userModulesDir(), subject) })
  t.after(mountSettingsRoutes(host, runtime))
  const request = async (body, status = 200, endpoint = BRIDGE_ENDPOINTS.moduleCapability) => {
    const result = await fetch(baseUrl + SETTINGS_BRIDGE_PREFIX + endpoint, {
      method: 'POST', headers: { 'x-module-id': id, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
    })
    const response = await result.json()
    assert.equal(result.status, status, response.message ?? endpoint)
    return endpoint === BRIDGE_ENDPOINTS.customTools ? response.value : response.value?.snapshot
  }
  const initial = await request({})
  await request({ action: 'create-recipe', recipeId: 'old' }, 400)
  await request({ action: 'create-recipe', refreshOnly: true }, 400)
  const capabilities = [{ use: 'official.filesystem', tools: ['read'], audience: 'main' }]
  const update = { action: 'replace', capabilities, expectedRevision: initial.revision }
  for (const invalid of [{ expectedModuleId: 'other' }, { expectedRevision: undefined }, { capabilities: null },
    { capabilityId: 'other' }, { action: 'create' }, { refreshOnly: true }, { capabilities: [{ use: './invalid' }] }]) {
    await request({ ...update, ...invalid }, 400)
  }
  const saved = await request(update)
  assert.deepEqual(saved.capabilities, capabilities)
  await request({ ...update, capabilities: [] }, 409)
  await request({ refreshOnly: true, expectedRevision: initial.revision }, 409)
  assert.deepEqual(await request({ refreshOnly: true, expectedRevision: saved.revision }), saved)

  const restricted = { use: 'plugin.custom-tools', audience: 'main', with: { requireApproval: ['fs'] } }
  const tools = [{ id: 'local_read', description: 'read', parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
    execute: { kind: 'fs', action: 'read', path: 'fixture.md' } }]
  const editTools = (customTools, expectedRevision, status) => request({ expectedModuleId: id, customTools, expectedRevision }, status, BRIDGE_ENDPOINTS.customTools)
  const scoped = [...capabilities, restricted]
  await request({ ...update, capabilities: scoped, expectedRevision: saved.revision })
  await editTools(tools)
  const first = await request({}, 200, BRIDGE_ENDPOINTS.customTools)
  const changed = [{ ...tools[0], description: 'updated' }]
  const second = await editTools(changed, first.revision)
  await editTools([], first.revision, 409)
  await editTools([], undefined, 409)
  assert.deepEqual((await request({}, 200, BRIDGE_ENDPOINTS.customTools)).customTools, changed)
  const declared = await request({})
  assert.deepEqual(declared.capabilities, scoped)
  await request({ ...update, expectedRevision: declared.revision })
  await editTools([], second.revision)
  const empty = await request({})
  await request({ expectedModuleId: id }, 400, BRIDGE_ENDPOINTS.customTools)
  await request({ expectedModuleId: 'other', refreshOnly: true }, 400, BRIDGE_ENDPOINTS.customTools)
  await request({ expectedModuleId: id, refreshOnly: true }, 200, BRIDGE_ENDPOINTS.customTools)
  assert.deepEqual(await request({}), empty)
  await editTools(tools)
  assert.deepEqual((await request({})).capabilities, capabilities)
})

async function mountActivityClient(t, baseUrl, onClientHooks) {
  const { Context } = await import('@deepseek-ai/cordis')
  const { createRequire, registerHooks } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const ts = (await import('typescript')).default
  const resolve = createRequire(import.meta.url)
  const { EventSource, getGlobalOrigin, setGlobalOrigin } = await import('undici')
  const eventSource = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  const priorOrigin = getGlobalOrigin()
  const client = new Context()
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: EventSource })
  setGlobalOrigin(baseUrl)
  t.after(async () => {
    try { await client.fiber.dispose() }
    finally {
      setGlobalOrigin(priorOrigin)
      if (eventSource) Object.defineProperty(globalThis, 'EventSource', eventSource)
      else delete globalThis.EventSource
    }
  })

  // The published Hub source is React-free. Only the browser entry's JSX needs transforming.
  const hubPath = resolve.resolve('@deepseek-ai/dsh-client-ui-session-panel/src/client/activities.ts')
  const hubUrl = pathToFileURL(hubPath).href
  const clientUrl = new URL('../../src/client/', import.meta.url).href
  const hook = registerHooks({ load(url, context, nextLoad) {
    if (url !== hubUrl && !(url.startsWith(clientUrl) && url.endsWith('.tsx'))) return nextLoad(url, context)
    const source = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
    return { format: 'module', source, shortCircuit: true }
  } })
  try {
    const { SessionPanelActivityHub } = await import(hubUrl)
    const { registerSessionActivities } = await import('../../src/client/app/session-panel/register-session-activities.tsx')
    const hub = new SessionPanelActivityHub()
    await client.use({ apply(ctx) {
      ctx.effect(() => registerSessionActivities(ctx, { t: key => key, onClientHooks }))
    } })
    assert.equal(client.get('sessionPanelActivities'), undefined)
    assert.equal(hub.registeredActivities.getSnapshot().length, 0)
    client.provide('sessionPanelActivities', hub)
    await t.waitFor(() => assert.equal(hub.registeredActivities.getSnapshot()[0]?.id, 'prompt-tool'))
    return hub
  } finally { hook.deregister() }
}

test('集成：官方 WebServer 校验会话活动读取与停止请求', async t => {
  const { request } = await import('node:http')
  const { baseUrl, stream, stop } = await startActivityWeb(t)
  const item = { sessionId: 'session-1', itemId: 'jobs:task-1' }
  const post = { method: 'POST', body: JSON.stringify(item) }
  for (const [route, options, status, code] of [
    [stream + '?sessionId=session-1', { localAddress: '127.0.0.2' }, 403, 'settings-not-exposed'],
    [stream + '?sessionId=session-1', { headers: { host: 'invalid.example' } }, 403, 'settings-not-exposed'],
    [stream + '?sessionId=session-1', { headers: { origin: 'http://127.0.0.1:1' } }, 403, 'settings-not-exposed'],
    [stream + '?sessionId=session-1', { method: 'POST' }, 405, 'settings-not-exposed'],
    [stream + '?sessionId=session-1', { headers: { 'x-module-id': '../invalid' } }, 400, 'module-identity-invalid'],
    [stream, {}, 400, 'bridge-request-invalid'],
    [stream + '?sessionId=session-1&sessionId=session-2', {}, 400, 'bridge-request-invalid'],
    [stop, {}, 405, 'settings-not-exposed'],
    [stop, { ...post, headers: { host: 'invalid.example' } }, 403, 'settings-not-exposed'],
    [stop, { ...post, headers: { origin: 'http://127.0.0.1:1' } }, 403, 'settings-not-exposed'],
    [stop, { ...post, headers: { 'x-module-id': '../invalid' } }, 400, 'module-identity-invalid'],
    [stop, { method: 'POST', body: JSON.stringify({ ...item, sessionId: ' session-1' }) }, 400, 'bridge-request-invalid'],
    [stop, { method: 'POST', body: JSON.stringify({ ...item, itemId: 'jobs:task\u0000' }) }, 400, 'bridge-request-invalid'],
    [stop, { method: 'POST', body: JSON.stringify({ ...item, unexpected: true }) }, 400, 'bridge-request-invalid'],
  ]) {
    const response = await new Promise((resolve, reject) => {
      const headers = options.body ? { 'content-type': 'application/json', ...options.headers } : options.headers
      request(baseUrl + route, { method: options.method, headers, localAddress: options.localAddress, signal: AbortSignal.timeout(2000) }, resolve)
        .once('error', reject).end(options.body)
    })
    assert.equal(response.statusCode, status, route)
    let body = ''
    for await (const chunk of response.setEncoding('utf8')) body += chunk
    assert.equal(JSON.parse(body).code, code)
  }
})

test('集成：会话面板按需接收活动并通过官方 WebServer 停止对应会话的任务', async t => {
  const web = await startActivityWeb(t)
  await web.mount([
    { id: 'task-1', status: 'done', text: 'Previously finished', time: 100 },
    ...Array.from({ length: 64 }, (_, i) => ({ id: 'done-' + i, status: 'done', text: 'Finished ' + i, time: i })),
  ])
  const { createPushSessionActivityProducer } = await import('../../src/runtime/session-activities.ts')
  let stopCalls = 0
  const runner = createPushSessionActivityProducer({
    id: 'live:runner',
    stop(sessionId, itemId) {
      stopCalls++
      runner.set(sessionId, [{ id: itemId, status: 'canceled', text: 'Running task', time: 200 }])
      return true
    },
  })
  const running = { id: 'task-1', status: 'running', text: 'Running task', stoppable: true }
  runner.set('session-1', [running, { id: 'task-2', status: 'waiting', text: 'Waiting task' }])
  const owner = await web.host.use({ apply(ctx) {
    ctx.effect(() => web.service().registerProducer(runner.producer))
  } })
  const hub = await mountActivityClient(t, web.baseUrl)
  assert.equal(web.requests.streams, 0)

  const items = sessionId => hub.items.getSnapshot().get(sessionId)?.get('prompt-tool') ?? []
  const release1 = hub.hold('session-1')
  const releaseAnother = hub.hold('session-1')
  const release2 = hub.hold('session-2')
  t.after(() => { release1(); releaseAnother(); release2(); hub.dispose() })
  await t.waitFor(() => assert.equal(web.requests.open.size, 2))
  await t.waitFor(() => assert.deepEqual(items('session-2'), []))
  runner.set('session-2', [
    { id: 'exclusive', status: 'attention', text: 'Separate task' },
    { id: 'task-1', status: 'done', text: 'The same task ID in session 2' },
  ])
  await t.waitFor(() => assert.equal(items('session-2')[0]?.text, 'Separate task'))
  await t.waitFor(() => assert.equal(items('session-1').length, 64))
  assert.deepEqual(items('session-1').slice(0, 3).map(item => item.text), ['Running task', 'Waiting task', 'Previously finished'])
  assert.equal(items('session-1').at(-1).text, 'Finished 3')
  releaseAnother()
  assert.equal(web.requests.open.size, 2)
  assert.equal(new Set(items('session-1').map(item => item.id)).size, 64)

  const runningItem = items('session-1').find(item => item.text === running.text)
  assert.ok(runningItem?.onStop)
  const stop = async (sessionId, itemId) => {
    const response = await fetch(web.baseUrl + web.stop, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, itemId }), signal: AbortSignal.timeout(2000),
    })
    assert.equal(response.status, 200)
    return (await response.json()).value.stopped
  }
  assert.equal(await stop('session-3', runningItem.id), false)
  assert.equal(await stop('session-2', runningItem.id), false)
  assert.equal(await stop('session-1', items('session-1').find(item => item.status === 'waiting').id), false)
  assert.equal(stopCalls, 0)
  assert.equal(await runningItem.onStop(), true)
  assert.equal(stopCalls, 1)
  await t.waitFor(() => assert.equal(items('session-1').find(item => item.id === runningItem.id)?.status, 'canceled'))
  assert.equal(await runningItem.onStop(), false)
  assert.equal(stopCalls, 1)

  await owner.dispose()
  await t.waitFor(() => assert.equal(items('session-1')[0]?.text, 'Previously finished'))
  await t.waitFor(() => assert.deepEqual(items('session-2'), []))
  release1()
  release2()
  await t.waitFor(() => assert.equal(web.requests.open.size, 0))
  const visited = []
  const releaseLookup = web.service().registerProducer({ id: 'lookup', list: sessionId => {
    visited.push(sessionId)
    return []
  } })
  assert.deepEqual(visited, [], '所有活动流释放后，注册生产者无需读取旧会话')
  releaseLookup()
})

test('集成：会话面板重连后采用新服务的同修订号快照', async t => {
  const web = await startActivityWeb(t)
  const activity = { id: 'task-1', status: 'running', text: 'Before reload' }
  const previous = await web.mount([activity])
  const hub = await mountActivityClient(t, web.baseUrl)
  const release = hub.hold('session-1')
  t.after(() => { release(); hub.dispose() })
  const current = () => hub.items.getSnapshot().get('session-1')?.get('prompt-tool')?.[0]
  await t.waitFor(() => assert.equal(current()?.text, activity.text))
  const revision = web.service().snapshot('session-1').revision

  await web.bridge.dispose()
  await previous.dispose()
  await web.mount([{ ...activity, text: 'After reload' }])
  assert.equal(web.service().snapshot('session-1').revision, revision)
  await web.mountBridge()
  await t.waitFor(() => assert.equal(web.requests.streams, 2), { timeout: 2500 })
  await t.waitFor(() => assert.equal(current()?.text, 'After reload'))
  release()
  await t.waitFor(() => assert.equal(web.requests.open.size, 0))
})
