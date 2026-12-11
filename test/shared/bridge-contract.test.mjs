import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeReq, fakeRes, handlerTable, isolatedHome } from '../fixtures/host-harness.mjs'
const { home } = isolatedHome('pt-contract-')
process.env.DSH_HOME = home
const {
  BRIDGE_ENDPOINTS, SETTINGS_BRIDGE_PREFIX, MAX_BRIDGE_BODY_BYTES,
} = await import('../../src/shared/bridge-contract.ts')
const { registerSettingsBridge } = await import('../../src/runtime/settings-bridge.ts')
const { bridgeTransaction } = await import('../../src/runtime/bridge-transaction.ts')
const { materializeModuleDefinition } = await import('../../src/host/module-slices.ts')
const bridgeDisposers = []
test.after(() => {
  for (const dispose of bridgeDisposers) dispose()
})


function makeHarness(otherServices = {}, logger = undefined) {
  const table = handlerTable()
  const sctx = {
    on: () => () => {},
    settings: {
      describe: () => [{ ns: 'prompt-tool', value: { promptText: 'P' }, base: {} }],
      mutate: async () => {},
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
    ns: 'prompt-tool',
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
  materializeModuleDefinition(subjectDir)
  const handlers = register({
    moduleDirectory: (id) => id === 'module-name-subject' ? subjectDir : '',
    overridesChanged: async () => { throw new Error('refresh unavailable') },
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
  materializeModuleDefinition(rulesDir)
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
    rulesChanged: (id, generation) => {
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

test('契约：sessionActivityStop 请求字段校验与拒绝矩阵', async () => {
  const handlers = register()
  const handler = handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.sessionActivityStop)
  assert.ok(handler, '/session-activity-stop 端点未注册')

  for (const badBody of [
    { sessionId: 's1', itemId: 'p:1', extra: true },
    {},
    { sessionId: '', itemId: 'p:1' },
    { sessionId: ' s1', itemId: 'p:1' },
    { sessionId: 's\u00001', itemId: 'p:1' },
    { sessionId: 's'.repeat(257), itemId: 'p:1' },
    { sessionId: 's1', itemId: '' },
    { sessionId: 's1', itemId: 'p\u0007:1' },
  ]) {
    const res = fakeRes()
    await handler(fakeReq({ body: badBody }), res)
    assert.equal(res.status, 400, `非法请求体应返回 400: ${JSON.stringify(badBody)}`)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.code, 'bridge-request-invalid')
  }

  const okRes = fakeRes()
  await handler(fakeReq({ body: { sessionId: 's1', itemId: 'missing:1' } }), okRes)
  assert.equal(okRes.status, 200)
  assert.deepEqual(JSON.parse(okRes.body), { ok: true, value: { stopped: false } })
})

test('契约：session-activities SSE 端点完整安全拒绝矩阵', async () => {
  const { SESSION_ACTIVITIES_STREAM_PATH } = await import('../../src/shared/session-activities.ts')
  const handlers = register()
  const streamPath = SETTINGS_BRIDGE_PREFIX + SESSION_ACTIVITIES_STREAM_PATH
  const handler = handlers.get(streamPath)
  assert.ok(handler, `${streamPath} SSE 端点未注册`)

  const nonLoopback = fakeRes()
  await handler(Object.assign(fakeReq({ method: 'GET', remoteAddress: '203.0.113.1' }), { url: `${streamPath}?sessionId=s1` }), nonLoopback)
  assert.equal(nonLoopback.status, 403)
  assert.equal(JSON.parse(nonLoopback.body).code, 'settings-not-exposed')

  const badHost = fakeRes()
  await handler(Object.assign(fakeReq({ method: 'GET', headers: { host: 'evil.example' } }), { url: `${streamPath}?sessionId=s1` }), badHost)
  assert.equal(badHost.status, 403)
  assert.equal(JSON.parse(badHost.body).code, 'settings-not-exposed')

  const crossPortOrigin = fakeRes()
  await handler(Object.assign(fakeReq({ method: 'GET', headers: { host: '127.0.0.1:4321', origin: 'http://127.0.0.1:9999' } }), { url: `${streamPath}?sessionId=s1` }), crossPortOrigin)
  assert.equal(crossPortOrigin.status, 403)
  assert.equal(JSON.parse(crossPortOrigin.body).code, 'settings-not-exposed')

  const postMethod = fakeRes()
  await handler(Object.assign(fakeReq({ method: 'POST' }), { url: `${streamPath}?sessionId=s1` }), postMethod)
  assert.equal(postMethod.status, 405)
  assert.equal(JSON.parse(postMethod.body).code, 'settings-not-exposed')

  for (const badQuery of [
    streamPath,
    `${streamPath}?sessionId=`,
    `${streamPath}?sessionId=%20s1`,
    `${streamPath}?sessionId=a%00b`,
    `${streamPath}?sessionId=${'x'.repeat(257)}`,
    `${streamPath}?sessionId=s1&sessionId=s2`,
  ]) {
    const res = fakeRes()
    await handler(Object.assign(fakeReq({ method: 'GET' }), { url: badQuery }), res)
    assert.equal(res.status, 400, `非法 SSE query 应返回 400: ${badQuery}`)
    assert.equal(JSON.parse(res.body).code, 'bridge-request-invalid')
  }
})

test('契约：会话活动服务 64 条上限优先保留活跃项与最新已结束项，并在 agent/disposed 清理缓存', async () => {
  const { installSessionActivities } = await import('../../src/runtime/session-activities.ts')
  const { EventEmitter } = await import('node:events')
  const emitter = new EventEmitter()
  const cleanups = []
  const service = installSessionActivities({
    on: (event, listener) => { emitter.on(event, listener); return () => emitter.off(event, listener) },
    effect: (fn) => { cleanups.push(fn()) },
  })
  try {
    let items = [
      { id: 'w1', status: 'waiting', text: 'waiting-1', time: 10 },
      { id: 'r1', status: 'running', text: 'running-1', time: 20 },
      { id: 'a1', status: 'attention', text: 'attention-1', time: 30 },
      ...Array.from({ length: 67 }, (_, i) => ({
        id: `done-${i}`,
        status: 'done',
        text: `done-${i}`,
        time: 1000 + i,
      })),
    ]
    service.registerProducer({
      id: 'cap-producer',
      list: () => items,
    })

    const snap1 = service.snapshot('s-cap')
    assert.equal(snap1.items.length, 64)
    assert.deepEqual(snap1.items.slice(0, 3).map(item => item.status), ['attention', 'running', 'waiting'])
    assert.equal(snap1.items[3].text, 'done-66')
    assert.equal(snap1.items[63].text, 'done-6')

    const snap2 = service.snapshot('s-cap')
    assert.equal(snap2.revision, snap1.revision, '未变更时 revision 稳定')

    items = []
    emitter.emit('agent/disposed', { agent: { session: { id: 's-cap' } } })
    const snap3 = service.snapshot('s-cap')
    assert.equal(snap3.items.length, 0)
    assert.equal(snap3.revision, 0, '无订阅者会话经 agent/disposed 清理后应移除旧状态缓存')
  } finally {
    for (const dispose of cleanups) dispose?.()
  }
})

async function loadRealSessionPanelModules() {
  const { createRequire } = await import('node:module')
  const ts = (await import('typescript')).default
  const req = createRequire(new URL('../../package.json', import.meta.url))
  const storeJs = readFileSync(req.resolve('@deepseek-ai/dsh-client-store'), 'utf8')
    .replace(/^import .* from "zustand\/.*";\r?\n/gm, '')
    .replace(/^import .* from "immer";\r?\n/gm, '')
  const storeUrl = 'data:text/javascript;base64,' + Buffer.from(storeJs).toString('base64')
  const compile = (spec) => {
    const src = readFileSync(req.resolve(spec), 'utf8')
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024 },
    }).outputText
      .replaceAll('"@deepseek-ai/dsh-client-store"', JSON.stringify(storeUrl))
      .replaceAll("'@deepseek-ai/dsh-client-store'", JSON.stringify(storeUrl))
    return 'data:text/javascript;base64,' + Buffer.from(out).toString('base64')
  }
  const { SessionPanelActivityHub } = await import(compile('@deepseek-ai/dsh-client-ui-session-panel/src/client/activities.ts'))
  const { islandSource } = await import(compile('@deepseek-ai/dsh-client-ui-session-panel/src/client/island.ts'))
  return { SessionPanelActivityHub, islandSource }
}

function createNodeHttpEventSource(url, httpModule) {
  const listeners = new Map()
  let closed = false
  let currentRes = undefined
  const dispatch = (type, event = {}) => {
    const set = listeners.get(type)
    if (!set) return
    for (const fn of Array.from(set)) fn(event)
  }
  const req = httpModule.get(url, (res) => {
    currentRes = res
    if (res.statusCode !== 200) {
      res.resume()
      dispatch('error')
      return
    }
    dispatch('open')
    res.setEncoding('utf8')
    let buffer = ''
    let eventName = 'message'
    let dataLines = []
    const flushEvent = () => {
      if (dataLines.length > 0) {
        dispatch(eventName, { data: dataLines.join('\n') })
      }
      eventName = 'message'
      dataLines = []
    }
    res.on('data', (chunk) => {
      buffer += chunk
      while (true) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (line === '') {
          flushEvent()
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
    })
    res.on('close', () => {
      if (!closed) dispatch('error')
    })
    res.on('error', () => {
      if (!closed) dispatch('error')
    })
  })
  req.on('error', () => {
    if (!closed) dispatch('error')
  })
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    close() {
      if (closed) return
      closed = true
      currentRes?.destroy()
      req.destroy()
      listeners.clear()
    },
  }
}

async function waitFor(predicate, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = predicate()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('集成：真实 HTTP 环回 SSE + SessionPanelActivityHub + 会话岛端到端流转与安全降级', async () => {
  const http = await import('node:http')
  const { registerHooks } = await import('node:module')
  const ts = (await import('typescript')).default
  const { SESSION_ACTIVITIES_SERVICE } = await import('../../engine/service-names.mjs')
  const { SESSION_ACTIVITIES_STREAM_PATH } = await import('../../src/shared/session-activities.ts')
  const { installSessionActivities, createPushSessionActivityProducer } = await import('../../src/runtime/session-activities.ts')
  const { createSessionActivitiesClient } = await import('../../src/client/data/session-activities-client.ts')
  const { SessionPanelActivityHub, islandSource } = await loadRealSessionPanelModules()

  const services = new Map()
  const table = handlerTable()
  const hostDisposers = []
  const hostScope = {
    on: () => () => {},
    settings: {
      describe: () => [{ ns: 'prompt-tool', value: { promptText: 'P' }, base: {} }],
      mutate: async () => {},
    },
    webServer: { register: table.register },
    agents: { list: () => [], get: () => undefined },
    tools: { schemas: () => [] },
    get: (name) => services.get(name),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') hostDisposers.push(d) },
  }
  const hostCtx = {
    inject: (_deps, cb) => cb(hostScope),
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') hostDisposers.push(d) },
    get: (name) => services.get(name),
  }

  const service = installSessionActivities(hostCtx)
  services.set(SESSION_ACTIVITIES_SERVICE, service)
  registerSettingsBridge(hostCtx, {
    ns: 'prompt-tool',
    models: () => ({ available: true, providers: [] }),
  })

  const streamRoutePath = SETTINGS_BRIDGE_PREFIX + SESSION_ACTIVITIES_STREAM_PATH
  const activeSseResponses = new Set()
  let totalSseRequests = 0

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const handler = table.handlers.get(url.pathname)
    if (!handler) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    if (url.pathname === streamRoutePath) {
      totalSseRequests += 1
      activeSseResponses.add(res)
      res.on('close', () => { activeSseResponses.delete(res) })
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(error))
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`

  const hub = new SessionPanelActivityHub()
  const island = islandSource(hub)
  const navigated = []
  const client = createSessionActivitiesClient({
    baseUrl,
    createEventSource: (url) => createNodeHttpEventSource(url, http),
    stopItem: async (sessionId, itemId) => {
      const response = await fetch(`${baseUrl}${SETTINGS_BRIDGE_PREFIX}${BRIDGE_ENDPOINTS.sessionActivityStop}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, itemId }),
      })
      const payload = await response.json()
      return payload.ok === true && payload.value?.stopped === true
    },
    onNavigate: (target, sessionId) => { navigated.push({ target, sessionId }) },
    formatProducerLabel: (label) => `来源：${label}`,
  })

  const unregisterHubActivity = hub.register({
    id: 'prompt-tool',
    title: () => '提示词工具',
    order: 350,
    showOnIsland: true,
    observe: (sessionId) => client.observe(String(sessionId)),
  })
  const offIsland = island.subscribe(() => {})
  const offItems = hub.items.subscribe(() => {})

  let alphaState = {
    'session-1': [
      { id: 'task-1', status: 'running', text: 'Alpha running job', time: 1000, stoppable: true },
      { id: 'task-2', status: 'waiting', text: 'Alpha waiting job', time: 900 },
    ],
  }
  const alphaListeners = new Set()
  let alphaStopCalls = 0
  const unregisterAlpha = service.registerProducer({
    id: 'alpha-runner',
    label: 'Alpha Runner',
    list: (sessionId) => alphaState[sessionId] ?? [],
    stop: async (sessionId, localId) => {
      if (sessionId !== 'session-1' || localId !== 'task-1') return false
      alphaStopCalls += 1
      alphaState['session-1'] = [
        { id: 'task-1', status: 'canceled', text: 'Alpha running job', time: 1000 },
        { id: 'task-2', status: 'waiting', text: 'Alpha waiting job', time: 900 },
      ]
      for (const listener of alphaListeners) listener('session-1')
      return true
    },
    subscribe: (listener) => {
      alphaListeners.add(listener)
      return () => { alphaListeners.delete(listener) }
    },
  })

  const beta = createPushSessionActivityProducer({
    id: 'beta:worker',
    label: 'Beta Worker',
  })
  const unregisterBeta = service.registerProducer(beta.producer)
  beta.set('session-1', [
    {
      id: 'task-1',
      status: 'attention',
      text: 'Beta needs approval',
      time: 1200,
      stoppable: true,
      navigate: { kind: 'workbench', moduleId: 'mod-beta' },
    },
    { id: 'task-done', status: 'done', text: 'Beta finished job', time: 1100 },
  ])
  beta.set('session-2', [
    { id: 'only-s2', status: 'running', text: 'Session 2 exclusive job', time: 1500 },
  ])

  let releaseHold1 = () => {}
  let releaseHold2 = () => {}

  try {
    // 1. 未 hold(sessionId) 零连接
    assert.equal(totalSseRequests, 0)
    assert.equal(activeSseResponses.size, 0)

    // 2. hold('session-1') 后实时建立 SSE，复合 ID 隔离不碰撞
    releaseHold1 = hub.hold('session-1')
    const s1Items = await waitFor(() => {
      const list = hub.items.getSnapshot().get('session-1')?.get('prompt-tool')
      return list && list.length === 4 ? list : undefined
    }, 4000, 'session-1 initial 4 items')
    assert.equal(activeSseResponses.size, 1)
    assert.equal(totalSseRequests, 1)
    assert.equal(new Set(s1Items.map(item => item.id)).size, 4, '同局部 id="task-1" 跨生产者不碰撞')

    const betaItem = s1Items.find(item => item.text === 'Beta needs approval')
    assert.ok(betaItem)
    assert.equal(betaItem.action?.kind, 'goto')
    betaItem.action.onClick()
    assert.deepEqual(navigated, [{ target: { kind: 'workbench', moduleId: 'mod-beta' }, sessionId: 'session-1' }])
    assert.ok(betaItem.details?.description?.includes('来源：Beta Worker'))

    // 3. 面板与会话岛计数同步（仅计 running/attention）
    const islandS1 = island.getSnapshot().get('session-1')
    assert.deepEqual(islandS1, [{ id: 'prompt-tool', title: '提示词工具', count: 2 }])

    // 4. 多会话隔离
    releaseHold2 = hub.hold('session-2')
    const s2Items = await waitFor(() => {
      const list = hub.items.getSnapshot().get('session-2')?.get('prompt-tool')
      return list && list.length === 1 ? list : undefined
    }, 4000, 'session-2 isolated item')
    assert.equal(s2Items[0].text, 'Session 2 exclusive job')
    assert.deepEqual(island.getSnapshot().get('session-2'), [{ id: 'prompt-tool', title: '提示词工具', count: 1 }])
    assert.equal(hub.items.getSnapshot().get('session-1')?.get('prompt-tool')?.length, 4)

    // 5. item.onStop() 端到端停止宿主生产者
    const alphaRunning = s1Items.find(item => item.text === 'Alpha running job')
    assert.ok(alphaRunning?.onStop)
    const stopped = await alphaRunning.onStop()
    assert.equal(stopped, true)
    assert.equal(alphaStopCalls, 1)

    await waitFor(() => {
      const list = hub.items.getSnapshot().get('session-1')?.get('prompt-tool')
      const stoppedItem = list?.find(item => item.text === 'Alpha running job')
      return stoppedItem?.status === 'canceled'
    }, 4000, 'stopped item status canceled')
    assert.deepEqual(island.getSnapshot().get('session-1'), [{ id: 'prompt-tool', title: '提示词工具', count: 1 }])

    // 6. 生产者释放立即清除
    unregisterAlpha()
    await waitFor(() => {
      const list = hub.items.getSnapshot().get('session-1')?.get('prompt-tool')
      return list && list.length === 2
    }, 4000, 'alpha producer removal cleared items')
    assert.deepEqual(island.getSnapshot().get('session-1'), [{ id: 'prompt-tool', title: '提示词工具', count: 1 }])

    // 7. 释放最后一个 hold 立即断开 SSE
    releaseHold1()
    releaseHold2()
    await waitFor(() => activeSseResponses.size === 0, 4000, 'all SSE connections closed after releasing holds')

    // 8. 无 sessionPanelActivities 服务时客户端安全降级
    registerHooks({
      load(url, context, nextLoad) {
        if (url.endsWith('.tsx')) {
          const source = readFileSync(new URL(url), 'utf8')
          const compiled = ts.transpileModule(source, {
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024, jsx: ts.JsxEmit.ReactJSX },
          }).outputText
          return { format: 'module', source: compiled, shortCircuit: true }
        }
        return nextLoad(url, context)
      },
    })
    const regMod = await import(new URL('../../src/client/app/session-panel/register-session-activities.tsx', import.meta.url).href)
    let injectedCalled = false
    const missingCtx = {
      inject: (deps, cb) => {
        if (deps.includes('sessionPanelActivities')) return { dispose: () => {} }
        injectedCalled = true
        return cb(missingCtx)
      },
      get: () => undefined,
    }
    const safeDispose = regMod.registerSessionActivities(missingCtx, { t: (k) => k })
    assert.equal(injectedCalled, false, '缺少 sessionPanelActivities 时不得触发回调或报错')
    assert.doesNotThrow(() => safeDispose())
  } finally {
    releaseHold1()
    releaseHold2()
    unregisterAlpha()
    unregisterBeta()
    offIsland()
    offItems()
    unregisterHubActivity()
    hub.dispose()
    client.dispose()
    for (const dispose of hostDisposers) dispose()
    await new Promise((resolve) => server.close(resolve))
  }
})
