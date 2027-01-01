import Sessions from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isolatedHome, tempDir } from '../fixtures/host-harness.mjs'
import { startRuleAgent } from '../fixtures/live-rule-agent.mjs'
import { registerModuleFileTools } from '../../src/runtime/module-file-tools.ts'
import { resolveModuleToolTarget } from '../../src/runtime/module-tool-target.ts'

test('资料导入：预览校验、私有资产和共享记忆保留、失败回滚', { timeout: 30000 }, async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const commands = await import('@deepseek-ai/dsh-commands')
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const { openMemoryKnowledge } = await import('../../src/host/memory-knowledge.ts')
  const { appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  const { registerTuiCommand } = await import('../../src/runtime/tui.ts')
  const { userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { readModuleDefinitionExport, restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const home = tempDir('pt-import-'), original = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (original === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = original })
  const id = 'import-fixture', dir = join(userModulesDir(), id), catalogDir = join(userModulesDir(), 'catalog-fixture')
  for (const [name, path] of [[id, dir], ['catalog-fixture', catalogDir]]) {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'module.yml'), JSON.stringify({ id: name, modules: ['module-data', 'instruction-hint'], rules: [] }))
    restoreModuleRules(path)
  }
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'data', 'private.jsonl'), 'PRIVATE LEDGER')
  writeFileSync(join(dir, 'unknown.bin'), 'UNKNOWN')
  const ctx = new Context()
  await ctx.use(storage.default); await ctx.use(json, { root: join(home, 'storage') }); await ctx.use(domain, { backend: 'json' })
  let memoryTable
  const facility = { open: async spec => {
    const opened = await ctx.storageDomain.open(spec)
    if (spec.name === 'prompt_tool_module_data') memoryTable = opened.table('memories')
    return opened
  } }
  await ctx.use(Sessions); await ctx.use(MemorySessionDataService)
  const agent = { id: 'user', session: await createLiveSession(ctx, { id: 'import-user' }) }
  const other = await createLiveSession(ctx, { id: 'other-session' })
  const signal = new AbortController().signal
  const send = (session, text) => session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const openOwner = () => openMemoryKnowledge(facility, async id => ctx.sessions.get(id))
  let owner = await openOwner()
  await ctx.use(commands.default); ctx.provide('settings', {})
  const { saveModuleParams } = await import('../../src/host/write-module.ts')
  const saveParam = async (target, key, value) => saveModuleParams(userModulesDir(), target, { [key]: value })
  await ctx.use({ name: 'import-command-test', inject: ['commands'], apply(scope) {
    registerTuiCommand(scope, () => [], () => ({ available: false, providers: [] }), async () => ({}), target => target === id ? dir : '', saveParam, async () => {}, () => owner)
  } })
  t.after(async () => { await owner.dispose(); await ctx.fiber.dispose() })
  await new Promise(resolve => setImmediate(resolve))
  const runImport = async (name, expectedRevision) => {
    const request = { moduleId: id, sourceDirectory: home, paths: [name, 'private.jsonl'], expectedRevision }
    return (await ctx.commands.execute(agent, '/prompt-tool data-import ' + JSON.stringify(request), [], signal)).result
  }
  writeFileSync(join(home, 'private.jsonl'), 'CONFLICT')
  assert.ok(ctx.commands.find(agent, 'prompt-tool'))
  const run = async input => (await ctx.commands.execute({ ...agent }, '/prompt-tool ' + input, [], signal)).result
  const globalStatus = await run('status')
  assert.equal(globalStatus.kind, 'success')
  assert.equal((await run(`module ${id} on instructionHint`)).kind, 'success')
  const configured = readModuleDefinitionExport(dir).text
  assert.equal((await run(`module ${id} config missing off`)).kind, 'error')
  assert.equal((await run('off instructionHint')).kind, 'error')
  assert.equal((await run(`module ${id} status`)).kind, 'success')
  assert.deepEqual(await run('status'), globalStatus)
  assert.equal((await run('off instructionHint')).kind, 'error')
  assert.equal(readModuleDefinitionExport(dir).text, configured)
  assert.equal((await run(`module ${id} off instructionHint`)).kind, 'success')
  assert.notEqual(readModuleDefinitionExport(dir).text, configured)
  const message = send(agent.session, '今后长期使用中文回答')
  const record = await owner.record(dir, agent.session.id, 'record-1', origin => appendMemoryLedger(dir, { type: 'fact', text: '长期使用中文回答' }, { sessionId: agent.session.id, signal, origin }), signal)
  assert.equal((await owner.learn(dir, { text: '长期使用中文回答', layer: 'expression', assessment: { decision: 'adopt' }, ref: record.reference.entryId, expectedRevision: owner.status(dir).revision }, signal)).state, 'adopted')
  const summary = await owner.consolidate(dir, agent.session.id, { expectedRevision: owner.status(dir).revision,
    refs: [record.reference.entryId], text: 'SHARED SUMMARY' }, signal)
  assert.equal(summary.state, 'published')
  const recall = () => owner.recall(dir, id, { action: 'recall', query: 'SHARED SUMMARY' }).total
  assert.equal(recall(), 1)
  const before = owner.status(dir, 'binding').binding
  const budgetKey = JSON.stringify([dir, before.moduleIdentity, agent.session.id])
  const limits = { inputTarget: 10, outputTokens: 10, timeoutMs: 10 }
  const reserved = await owner.assisted.reserve(budgetKey, message.data.id, 10, limits)
  assert.equal(reserved.state, 'reserved')
  const reason = '历史失败原因'
  await owner.assisted.settle(budgetKey, reserved.id, 'failed', 120001, 32769, reason)
  writeFileSync(join(home, 'reject.md'), 'REJECTED')
  const staleImport = JSON.parse((await runImport('reject.md')).text)
  await owner.record(dir, agent.session.id, 'record-2', origin => appendMemoryLedger(dir, { type: 'fact', text: '预览后新增记录' }, { sessionId: agent.session.id, signal, origin }), signal)
  assert.equal((await runImport('reject.md', staleImport.revision)).kind, 'error')
  const preserved = owner.status(dir, 'binding').binding, oldDefinition = readModuleDefinitionExport(dir).text
  const { ctx: files, agent: writer } = await startRuleAgent(t)
  const target = (exec, moduleId) => resolveModuleToolTarget(exec, userModulesDir(), () => [id, 'catalog-fixture'], moduleId)
  t.after(registerModuleFileTools(writer.ctx, { target }))
  await new Promise(resolve => setImmediate(resolve))
  const path = 'data/append-race.txt'
  const append = async moduleId => (await files.tools.execute({ agent: writer, signal, calls: [
    { type: 'tool-call', id: 'append-' + moduleId, name: 'module_append', arguments: JSON.stringify({ moduleId, path, content: 'ACK' }) },
  ] })).results[0].result
  let concurrent, unrelated
  const failure = t.mock.method(memoryTable, 'put', async () => {
    concurrent ??= await append(id)
    unrelated ??= await append('catalog-fixture')
    throw new Error('STORAGE WRITE FAILED')
  })
  const failedImport = JSON.parse((await runImport('reject.md')).text)
  assert.equal((await runImport('reject.md', failedImport.revision)).kind, 'error')
  assert.equal(existsSync(join(dir, 'data', 'reject.md')), false)
  assert.deepEqual(owner.status(dir, 'binding').binding, preserved)
  assert.equal(concurrent.isError, true, '交接尚未提交，不能确认可能随回滚丢失的追加')
  assert.equal(unrelated.value?.appended, true, '其他模块仍可追加')
  assert.equal(readFileSync(join(catalogDir, path), 'utf8'), 'ACK\n')
  assert.deepEqual(JSON.parse((await runImport('reject.md')).text), failedImport, '回滚后导入预览仍有效')
  assert.equal((await append(id)).value?.appended, true)
  assert.equal(readFileSync(join(dir, path), 'utf8'), 'ACK\n', '回滚后重试只写一行')
  failure.mock.restore()
  assert.deepEqual(owner.status(dir, 'binding').binding, preserved, '持久失败恢复原目录身份和完整绑定')
  assert.equal(readModuleDefinitionExport(dir).text, oldDefinition)
  const assertPreserved = previous => {
    const after = owner.status(dir, 'binding').binding
    assert.notEqual(after.moduleIdentity, previous.moduleIdentity)
    assert.notEqual(after.identity, previous.identity, '模块内记忆目录身份随受控目录交换')
    for (const key of ['enabled', 'publications', 'learning']) assert.deepEqual(after[key], previous[key], key)
  }
  const beforeImport = owner.status(dir, 'binding').binding, name = 'external.md'
  writeFileSync(join(home, name), 'NEW')
  const importPreview = JSON.parse((await runImport(name)).text)
  assert.deepEqual(importPreview.entries.map(row => row.state), ['create', 'conflict'])
  const result = await runImport(name, importPreview.revision)
  assert.equal(result.kind, 'success', result.text)
  assert.equal(readFileSync(join(dir, 'data', name), 'utf8'), 'NEW')
  assert.equal(readFileSync(join(dir, 'data', 'private.jsonl'), 'utf8'), 'PRIVATE LEDGER')
  assertPreserved(beforeImport)
  const imported = owner.status(dir, 'binding').binding
  assert.equal(owner.learning(dir)[0].state, 'adopted')
  assert.equal(recall(), 1)
  const importedBudgetKey = JSON.stringify([dir, imported.assistedIdentity ?? imported.moduleIdentity, agent.session.id])
  assert.equal(importedBudgetKey, budgetKey)
  assert.equal((await owner.assisted.reserve(importedBudgetKey, message.data.id, 10, limits)).state, 'deferred', '导入不能重获已消费回合额度')
  const skipped = JSON.parse((await runImport(name)).text)
  assert.equal(JSON.parse((await runImport(name, skipped.revision)).text).installed, false)
  assert.deepEqual(owner.status(dir, 'binding').binding, imported)
  await owner.dispose()
  owner = await openOwner()
  assert.equal(owner.status(dir).state, 'bound', '重新打开持久域仍保持绑定')
  assert.equal(recall(), 1, '导入和重启保留已发布的摘要')
  assert.equal((await owner.assisted.reserve(importedBudgetKey, message.data.id, 10, limits)).state, 'deferred')
  const next = send(agent.session, '继续整理')
  const resumed = await owner.assisted.reserve(importedBudgetKey, next.data.id, 10, limits, agent.session.id)
  assert.equal(resumed.state, 'reserved', resumed.reason)
  const follow = (previousId, sessionId = agent.session.id) => owner.assisted.reserve(importedBudgetKey, next.data.id, 10, limits, sessionId, previousId)
  assert.equal((await follow(resumed.id)).state, 'deferred', '未结算不得续批')
  await owner.assisted.settle(importedBudgetKey, resumed.id, 'published', 8, 12)
  assert.equal((await follow()).state, 'deferred', '不能再次启动同一根消息')
  assert.equal((await follow('missing')).state, 'deferred')
  assert.equal((await follow(resumed.id, other.id)).state, 'deferred')
  assert.equal((await owner.assisted.reserve('other-key', next.data.id, 10, limits, agent.session.id, resumed.id)).state, 'deferred')
  assert.equal((await owner.assisted.reserve(importedBudgetKey, message.data.id, 10, limits, agent.session.id, resumed.id)).state, 'deferred')
  const [continued, replay] = await Promise.all([follow(resumed.id), follow(resumed.id)])
  assert.equal(continued.state, 'reserved', continued.reason)
  assert.equal(replay.state, 'deferred')
  await owner.assisted.settle(importedBudgetKey, continued.id, 'failed', 9, 13)
  assert.equal((await follow(continued.id)).state, 'deferred', '失败不得续批')
  assert.equal((await follow(resumed.id)).state, 'deferred', '不能重用更早的成功预约')
  const resumedBudget = owner.assisted.read(importedBudgetKey)
  assert.equal(resumedBudget.attempts[0].reason, reason)
  assert.equal(resumedBudget.attempts[0].tokens, 32769)
  assert.equal(resumedBudget.attempts[0].elapsedMs, 120001)
  assert.equal(readFileSync(join(dir, 'data', 'private.jsonl'), 'utf8'), 'PRIVATE LEDGER')
  assert.equal(readFileSync(join(dir, 'unknown.bin'), 'utf8'), 'UNKNOWN')
  agent.session = other
  const [learning] = owner.learning(dir)
  assert.equal(learning.state, 'adopted')
  await owner.manage(dir, { moduleId: id, expectedRevision: owner.status(dir).revision, action: 'learning-withdraw', learningId: learning.id }, other.id, signal)
  assert.equal(owner.status(dir, 'binding').binding.learning.find(row => row.id === learning.id).state, 'withdrawn', '另一会话可撤回共享学习')
  const { duplicateUserModule } = await import('../../src/host/module-catalog.ts')
  const { removeUserModule } = await import('../../src/host/module-capabilities.ts')
  const duplicate = () => duplicateUserModule(id, userModulesDir(), undefined, owner.hasOverview)
  const first = duplicate()
  assert.equal(first.ok, true)
  const firstDir = join(userModulesDir(), first.id)
  await owner.manage(firstDir, { moduleId: first.id, action: 'disable', expectedRevision: owner.status(firstDir).revision }, other.id, signal)
  assert.equal(removeUserModule(first.id).ok, true)
  const second = duplicate()
  assert.equal(second.ok, true)
  const copyDir = join(userModulesDir(), second.id)
  assert.equal(owner.continuityEnabled(copyDir), true)
  assert.equal(owner.records(copyDir).length, owner.records(dir).length)
  renameSync(dir, dir + '-original'); cpSync(dir + '-original', dir, { recursive: true })
  assert.equal(owner.status(dir).state, 'unavailable', '普通目录替换不能沿用受控导入的身份交接')
})

test('模块检索按声明选材，缺少记忆存储时仍可读写普通文件并回取会话原文', async t => {
  const { createSourceRetrievalProvider } = await import('../../src/runtime/source-retrieval.ts')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { openMemoryKnowledge } = await import('../../src/host/memory-knowledge.ts')
  const f = fixture(t), { ctx, agent } = await startRuleAgent(t)
  restoreModuleRules(f.dir)
  const beta = join(f.root, 'modules', 'beta')
  mkdirSync(beta)
  writeFileSync(join(beta, 'module.yml'), 'id: beta\nmodules: []\nrules: []\n')
  const { readMemoryLedger, appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  assert.equal(readMemoryLedger(f.dir).total, 0)
  const event = text => ({ seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  let history = event('HISTORY ONE')
  let owner
  const host = { target: (exec, id) => resolveModuleToolTarget(exec, join(f.root, 'modules'), () => ['alice', 'beta'], id) }
  t.after(registerModuleFileTools(agent.ctx, host))
  const retrieval = createSourceRetrievalProvider(host, async id => {
    assert.equal(id, 'old')
    return { id, snapshotEvents: () => [history] }
  }, () => owner)
  mkdirSync(join(f.dir, 'data'))
  writeFileSync(join(f.dir, 'data', 'current.md'), 'CURRENT ＤＯＣＵＭＥＮＴ\nCURRENT DOCUMENT')
  const offRetrieval = retrieval.mount(agent.ctx, { paths: ['data/'], sessions: ['old'] }, { agent, moduleId: 'alice', sourceModuleDir: f.dir })
  t.after(offRetrieval)
  const child = {}
  createScope(ctx, child, { parent: agent })
  assert.equal(ctx.tools.get('search_sources', child), undefined, '子代理不继承父代理的检索来源')
  const searchDescription = () => ctx.tools.get('search_sources', agent).description
  assert.match(searchDescription(), /alice/, '记忆未初始化时也能确认检索模块 ID')
  const removeBeta = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, { agent, moduleId: 'beta', sourceModuleDir: beta })
  assert.match(searchDescription(), /beta/)
  removeBeta()
  assert.doesNotMatch(searchDescription(), /beta/)
  await new Promise(resolve => setImmediate(resolve))
  let calls = 0
  const call = async (name, args) => (await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'knowledge-' + ++calls, name, arguments: JSON.stringify({ moduleId: 'alice', ...args }) }], agent, signal: new AbortController().signal })).results[0].result
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.isError, false, JSON.stringify(result)); return result.value }
  const note = { path: 'data/note.md' }
  assert.equal((await ok('module_append', { ...note, content: '普通文件' })).appended, true)
  assert.equal((await ok('module_read', note)).content, '普通文件\n')
  for (const path of ['ledger.jsonl', '.ledger.json', 'general/ledger.jsonl', 'projects/events.jsonl']) {
    mkdirSync(dirname(join(f.dir, 'data', path)), { recursive: true })
    const row = { t: 1000, note: 'user content' }
    await ok('module_append', { path: 'data/' + path, entry: row })
    assert.deepEqual(JSON.parse((await ok('module_read', { path: 'data/' + path })).content), row)
  }
  assert.equal(readMemoryLedger(f.dir).total, 0)
  const timeline = await ok('search_sources', { mode: 'timeline', query: 'user content' })
  assert.equal(timeline.hits.length, 3)
  assert.equal((await ok('open_reference', { reference: timeline.hits[0].reference })).content, timeline.hits[0].content)
  for (const path of ['.memory/ledger.jsonl', '.memory/overview.md']) {
    assert.equal((await call('module_read', { path: 'data/' + path })).isError, true, path)
    assert.equal((await call('module_append', { path: 'data/' + path, content: 'LEAK' })).isError, true, path)
  }
  const { hits } = await ok('search_sources', { query: 'CURRENT DOCUMENT', limit: 1 })
  assert.deepEqual(hits.map(hit => hit.match), ['exact'], '优先返回精确命中，归一化命中不能提前占满名额')
  assert.equal((await ok('open_reference', { reference: hits[0].reference })).content, 'CURRENT DOCUMENT')
  const unknown = await call('search_sources', { moduleId: 'missing', query: 'CHANGED' })
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /alice/)
  assert.doesNotMatch(unknown.content[0].text, /beta/, '未提供检索的模块不进入候选')
  const [hit] = (await ok('search_sources', { query: 'HISTORY ONE' })).hits
  assert.equal((await ok('open_reference', { reference: hit.reference })).content, hit.content)
  history = event('CHANGED')
  assert.equal((await call('open_reference', { reference: hit.reference })).isError, true)
  await ctx.use((await import('@deepseek-ai/dsh-storage')).default)
  await ctx.use(await import('@deepseek-ai/dsh-storage-json'), { root: join(f.root, 'storage') })
  await ctx.use(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' })
  let source = event('ORIGINAL MARKER' + 'x'.repeat(9000) + 'END')
  source.data.source.kind = 'agent-message'
  const session = { id: 'unlisted', snapshotEvents: () => [source] }
  let loads = 0
  owner = await openMemoryKnowledge(ctx.storageDomain, async (id, _signal, seq) => {
    loads++
    assert.equal(id, session.id)
    assert.equal(seq, source.seq)
    return session
  })
  const opened = owner
  t.after(() => opened.dispose())
  const signal = new AbortController().signal
  const record = await owner.record(f.dir, session.id, 'write', origin => appendMemoryLedger(f.dir, { type: 'fact', text: '记录' }, { sessionId: session.id, origin, signal }), signal, { session })
  assert.deepEqual((await ok('search_sources', { query: '记录' })).hits, [])
  const { reference } = owner.recall(f.dir, 'alice', { action: 'detail', targetId: record.reference.entryId })
  assert.deepEqual((await ok('search_sources', { query: 'ORIGINAL MARKER' })).hits, [])
  assert.equal(loads, 0)
  const page = await ok('open_reference', { reference })
  assert.match(page.content, /ORIGINAL MARKER/)
  assert.match((await ok('open_reference', { reference: page.nextReference })).content, /END/)
  source = event('CHANGED')
  assert.equal((await call('open_reference', { reference })).isError, true)
  owner = undefined
  assert.equal((await call('open_reference', { reference })).isError, true)
  assert.equal(loads, 3)
})

function fixture(t) {
  const root = tempDir('pt-module-file-')
  const moduleRoot = join(root, 'modules')
  const dir = join(moduleRoot, 'alice')
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'assets', 'knowledge.md'), 'KNOWLEDGE')
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nname: Alice\nmodules: []\nrules: []\n')
  const tools = new Map()
  let rebuilds = 0
  const dispose = registerModuleFileTools({
    inject: (_deps, callback) => ({ dispose: callback({ tools: { register: tool => {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } } }) }),
  }, { root: moduleRoot, target: (exec, moduleId) => resolveModuleToolTarget(exec, moduleRoot, () => ['alice'], moduleId), rebuild: async () => { rebuilds += 1 } })
  t.after(() => { dispose(); assert.equal(tools.size, 0) })
  return { root, dir, tools, rebuilds: () => rebuilds }
}

test('收窄检索来源时，发布冲突和重试都不能恢复旧权限', async t => {
  const { moduleRoot } = isolatedHome('retrieval-scope-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { createSourceRetrievalProvider } = await import('../../src/runtime/source-retrieval.ts')
  const { loadKnowledgeSession } = await import('../../src/runtime/memory-knowledge.ts')
  const { toolServiceName } = await import('../../src/engine/service-names.ts')
  const { restoreModuleRules, commitModuleDefinition, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const history = (await ctx.agents.create({ sessionId: 'history', agentOptions: { provider: 'local', model: 'fixture' } })).agent
  history.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'marker' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const ids = ['lookup', 'other']
  const host = { target: (exec, id) => resolveModuleToolTarget(exec, moduleRoot, () => ids, id) }
  const provider = createSourceRetrievalProvider(host, (id, signal) => loadKnowledgeSession(ctx, id, signal))
  ctx.provide(toolServiceName('retrieval'), provider)
  const scope = { paths: ['assets/note.md'], sessions: ['history'], synonymsFile: 'assets/terms.json' }
  const definition = (id, options, mode) => JSON.stringify({ id, capabilities: [
    { use: 'plugin.retrieval', with: options },
    { use: 'plugin.presentation', with: { mode } },
  ] })
  for (const id of ids) {
    const dir = join(moduleRoot, id)
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets', 'note.md'), ['x'.repeat(8191) + 'marker', ...['abcd', 'a1234'].map(word => 'x'.repeat(8189) + word)].join('\n'))
    writeFileSync(join(dir, 'assets', 'other.md'), 'unpublished')
    writeFileSync(join(dir, 'assets', 'terms.json'), '[["alias","marker"],["abc","bcd"],["a12","5"]]')
    writeFileSync(join(dir, 'module.yml'), definition(id, scope, 'native'))
    restoreModuleRules(dir)
  }
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => ids })
  t.after(() => assembly.dispose())
  await assembly.settled()
  const publish = (options, mode) => {
    commitModuleDefinition(loadModuleDefinition(join(moduleRoot, 'lookup')), definition('lookup', options, mode))
    return assembly.refresh()
  }
  const execute = async (moduleId, args) => (await ctx.tools.execute({ agent, signal: AbortSignal.timeout(3000), calls: [
    { type: 'tool-call', id: 'retrieve', name: args.reference ? 'open_reference' : 'search_sources', arguments: JSON.stringify({ moduleId, ...args }) },
  ] })).results[0].result
  for (const query of ['abc', 'a12']) {
    const primary = (await execute('lookup', { query })).value.hits
    assert.ok(primary.some(hit => hit.reference.kind === 'file' && hit.match === 'exact' && hit.content.includes(query)))
  }
  for (const reduced of [{ paths: ['assets/other.md'] }, { sessions: [] }, { synonymsFile: undefined }]) {
    const hits = (await execute('lookup', { query: 'alias' })).value.hits
    assert.deepEqual(new Set(hits.map(hit => hit.reference.kind)), new Set(['file', 'session']))
    const next = { ...scope, ...reduced }
    await assert.rejects(publish(next, 'ptc'), /plugin.presentation/)
    for (const { reference } of hits) {
      const revoked = reference.kind === 'file' ? 'paths' in reduced : 'sessions' in reduced
      assert.equal((await execute('lookup', { reference })).isError, revoked, reference.kind)
    }
    await assert.rejects(assembly.refresh(), /plugin.presentation/)
    const remaining = (await execute('lookup', { query: 'alias' })).value.hits
    assert.equal(remaining.length, next.synonymsFile ? 1 : 0)
    assert.deepEqual((await execute('lookup', { query: 'unpublished' })).value.hits, [])
    assert.equal((await execute('other', { query: 'alias' })).value.hits.length, 2)
    await publish(scope, 'native')
  }
  await assembly.dispose()
  assert.equal(ctx.tools.get('search_sources', agent), undefined)
})

test('模块文件工具：读三处根、缺失为空、追加文本与 JSON 行', async t => {
  const f = fixture(t)
  const read = f.tools.get('module_read')
  const append = f.tools.get('module_append')
  assert.ok(read, '必须注册文件读取工具')
  assert.ok(append, '必须注册文件追加工具')

  assert.ok(read.parameters.required.includes('moduleId'))
  await assert.rejects(read.execute({ path: 'memory.md' }, {}), /moduleId/, '缺少模块标识时由宿主拒绝')
  assert.deepEqual(await read.execute({ moduleId: 'alice', path: 'memory.md' }, {}), { path: 'memory.md', content: '', bytes: 0 })
  assert.deepEqual(await read.execute({ moduleId: 'alice', path: 'assets/knowledge.md' }, {}),
    { path: 'assets/knowledge.md', content: 'KNOWLEDGE', bytes: 9 })
  assert.deepEqual(await read.execute({ moduleId: 'alice', path: 'data/AGENTS.md' }, {}),
    { path: 'data/AGENTS.md', content: '', bytes: 0 }, 'data/ 尚未装配时缺失为空')

  await append.execute({ moduleId: 'alice', path: 'memory.md', content: 'PRIVATE NOTE' }, {})
  assert.equal(readFileSync(join(f.dir, 'memory.md'), 'utf8'), 'PRIVATE NOTE\n')
  writeFileSync(join(f.dir, 'memory.md'), 'UPDATED MEMORY')
  assert.deepEqual(await read.execute({ moduleId: 'alice', path: 'memory.md' }, {}),
    { path: 'memory.md', content: 'UPDATED MEMORY', bytes: 14 }, '每次读最新内容')

  await append.execute({ moduleId: 'alice', path: 'data/events.jsonl', entry: { type: 'fact', text: 'a' } }, {})
  await append.execute({ moduleId: 'alice', path: 'data/events.jsonl', entry: { type: 'gain', text: 'b' } }, {})
  const lines = readFileSync(join(f.dir, 'data', 'events.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2, 'entry 一次一行')
  assert.deepEqual(JSON.parse(lines[0]), { type: 'fact', text: 'a' })
  assert.deepEqual(JSON.parse(lines[1]), { type: 'gain', text: 'b' })
  assert.deepEqual(await read.execute({ moduleId: 'alice', path: 'data/events.jsonl' }, {}),
    { path: 'data/events.jsonl', content: '{"type":"fact","text":"a"}\n{"type":"gain","text":"b"}\n', bytes: Buffer.byteLength('{"type":"fact","text":"a"}\n{"type":"gain","text":"b"}\n') })

  assert.deepEqual(await append.execute({ moduleId: 'alice', path: 'memory.md', content: '   ' }, {}), { appended: false, path: 'memory.md' })
  assert.equal(readFileSync(join(f.dir, 'memory.md'), 'utf8'), 'UPDATED MEMORY', '空白不写')
  assert.equal(f.rebuilds(), 0, '文件操作不触发重新装配')

  const { appendMemoryLedger, readMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  appendMemoryLedger(f.dir, { type: 'fact', text: '保存记录' }, { sessionId: 'owner' })
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/.memory/ledger.jsonl', content: 'x' }, {}))
  assert.equal(readMemoryLedger(f.dir).total, 1)
})

test('模块文件工具：越界、链接与非法请求拒绝，零写盘', async t => {
  const f = fixture(t)
  const read = f.tools.get('module_read')
  const append = f.tools.get('module_append')

  for (const path of ['../module.yml', '/etc/passwd', 'configs/x.md', 'assets\\x.md', 'assets/../module.yml', '']) {
    await assert.rejects(read.execute({ moduleId: 'alice', path }, {}), /非法资源路径|只能位于|非空/, path)
  }
  await assert.rejects(read.execute({ moduleId: 'alice', path: 'data/../module.yml' }, {}), /非法资源路径/)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'assets/knowledge.md', content: 'x' }, {}), /只能追加到/)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl' }, {}), /之一/)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl', content: 'x', entry: {} }, {}), /之一/)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl', entry: [] }, {}), /JSON 对象|must be an object/)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl', entry: {}, extra: 1 }, {}), /未知字段/)
  await assert.rejects(read.execute({ moduleId: 'alice', path: 'data/x.jsonl', extra: 1 }, {}), /未知字段/)

  const outside = join(f.root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'x.md'), 'OUTSIDE')
  symlinkSync(outside, join(f.dir, 'data'), 'junction')
  await assert.rejects(read.execute({ moduleId: 'alice', path: 'data/x.md' }, {}), /链接|link/)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl', content: 'BAD' }, {}), /链接|link/)
  assert.equal(readFileSync(join(outside, 'x.md'), 'utf8'), 'OUTSIDE', '链接目标不被改写')
})

test('模块文件工具：大小、编码与目录边界', async t => {
  const f = fixture(t)
  const read = f.tools.get('module_read')
  const append = f.tools.get('module_append')

  writeFileSync(join(f.dir, 'assets', 'big.md'), Buffer.alloc(1024 * 1024 + 1, 0x61))
  await assert.rejects(read.execute({ moduleId: 'alice', path: 'assets/big.md' }, {}), /1 MiB/)
  writeFileSync(join(f.dir, 'assets', 'bad.md'), Buffer.from([0xff, 0xfe, 0x00]))
  await assert.rejects(read.execute({ moduleId: 'alice', path: 'assets/bad.md' }, {}), /UTF-8|utf-8|encoded/i)

  mkdirSync(join(f.dir, 'data', 'nested'), { recursive: true })
  await assert.rejects(read.execute({ moduleId: 'alice', path: 'data/nested' }, {}), /不是普通文件/)

  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl', content: 'a'.repeat(1024 * 1024) }, {}), /1 MiB/, '自动补齐的换行计入单次上限')
  writeFileSync(join(f.dir, 'memory.md'), 'a'.repeat(1024 * 1024 - 2))
  await append.execute({ moduleId: 'alice', path: 'memory.md', content: 'x\n' }, {})
  assert.equal((await read.execute({ moduleId: 'alice', path: 'memory.md' }, {})).bytes, 1024 * 1024)
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'memory.md', content: 'x' }, {}), /1 MiB/, '写侧不制造读不出来的文件')
  writeFileSync(join(f.dir, 'data', 'ledger-big.jsonl'), Buffer.alloc(1024 * 1024 + 1, 0x0a))
  const big = await read.execute({ moduleId: 'alice', path: 'data/ledger-big.jsonl' }, {})
  assert.ok(big.bytes > 1024 * 1024, 'data 读上限与 8 MiB 写上限对齐')
  writeFileSync(join(f.dir, 'data', 'full.jsonl'), Buffer.alloc(8 * 1024 * 1024, 0x0a))
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/full.jsonl', content: 'x' }, {}), /8 MiB/)
})
