import SessionProjections from '@deepseek-ai/dsh-session-projection'
import Sessions from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isolatedHome, tempDir } from '../fixtures/host-harness.mjs'
import { startRuleAgent } from '../fixtures/live-rule-agent.mjs'
import { registerModuleFileTools } from '../../src/runtime/module-file-tools.ts'
import { resolveModuleToolTarget } from '../../src/runtime/module-tool-target.ts'

test('用户升级与资料导入：预览校验、私有资产和共享记忆保留、失败回滚', { timeout: 30000 }, async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const commands = await import('@deepseek-ai/dsh-commands')
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const { openSoulKnowledge } = await import('../../src/host/soul-knowledge.ts')
  const { appendSoulLedger } = await import('../../src/host/soul-ledger.ts')
  const { registerTuiCommand } = await import('../../src/runtime/tui.ts')
  const { packageModulesDir, userModulesDir } = await import('../../src/host/module-dirs.ts')
  const { readModuleDefinitionExport, restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { readSoulUpgradePreview } = await import('../../src/host/soul-upgrade.ts')
  const { SOUL_ORGANIZE_TASK } = await import('../../src/engine/auxiliary-dispatch.ts')
  const { capabilityDefinition } = await import('../../src/shared/capabilities/catalog.ts')
  const { parse, stringify } = await import('yaml')
  const home = tempDir('pt-upgrade-'), original = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (original === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = original })
  const seed = readdirSync(packageModulesDir()).map(id => join(packageModulesDir(), id)).find(dir => {
    const value = parse(readFileSync(join(dir, 'module.yml'), 'utf8'))
    return value.capabilities?.some(row => row.use === 'plugin.soul-maintenance')
  })
  assert.ok(seed)
  const catalogDir = join(userModulesDir(), 'catalog-fixture')
  const current = parse(readFileSync(join(seed, 'module.yml'), 'utf8'))
  const maintenance = current.capabilities.find(row => row.use === 'plugin.soul-maintenance')
  const expectedTarget = maintenance.with.assistedInputTarget
  const obsolete = { assistedSessionTokens: 100, assistedSessionMs: 100, assistedBacklogTurns: 1 }
  Object.assign(maintenance.with, obsolete)
  for (const key of Object.keys(obsolete)) assert.ok(!capabilityDefinition(maintenance.use).options.includes(key), key)
  delete maintenance.with.assistedInputTarget
  const selfConfig = value => value.rules.flatMap(rule => rule.then).find(action => action.config?.fill === 'soul-self-changes').config
  delete selfConfig(current).text
  const prompt = current.rules.find(rule => rule.then.some(action => action.kind === 'auxiliary-prompt' && action.task === SOUL_ORGANIZE_TASK))
  const custom = { id: 'custom-prompt', enabled: false, then: [{ if: { scope: { audience: 'main' } }, then: [], else: prompt.then }] }
  current.rules[current.rules.indexOf(prompt)] = custom
  current.id = 'catalog-fixture'
  cpSync(seed, catalogDir, { recursive: true })
  writeFileSync(join(catalogDir, 'module.yml'), stringify(current))
  restoreModuleRules(catalogDir)
  const upgrade = readSoulUpgradePreview(catalogDir)
  assert.equal(upgrade.status, 'ready')
  const upgraded = parse(upgrade.candidate)
  assert.deepEqual(upgraded.rules.find(rule => rule.id === custom.id), custom)
  assert.ok(!upgraded.rules.some(rule => rule.id === prompt.id), '停用规则的条件分支已有同任务提示，不能另加默认规则')
  assert.ok(selfConfig(upgraded).text?.trim(), '旧包未带私有骨架时，升级保留可用的默认人设')
  assert.equal(upgraded.capabilities.find(row => row.use === maintenance.use).with.assistedInputTarget, expectedTarget)
  assert.equal(upgraded.moduleConfigs, undefined)
  const id = 'upgrade-fixture', dir = join(userModulesDir(), id)
  mkdirSync(userModulesDir(), { recursive: true }); cpSync(seed, dir, { recursive: true })
  const definition = parse(readFileSync(join(dir, 'module.yml'), 'utf8'))
  delete selfConfig(definition).text
  definition.rules = definition.rules.filter(rule => rule.id !== prompt.id)
  definition.id = id
  definition.modules = definition.capabilities.map(row => capabilityDefinition(row.use).legacy)
  definition.moduleConfigs = Object.fromEntries(definition.capabilities.filter(row => row.with).map(row =>
    [capabilityDefinition(row.use).legacy, { enabled: true, ...row.with }]))
  delete definition.capabilities
  delete definition.moduleConfigs['soul-maintenance'].assistedInputTarget
  writeFileSync(join(dir, 'module.yml'), stringify(definition))
  restoreModuleRules(dir)
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'data', 'SELF.src.md'), 'USER SKELETON')
  writeFileSync(join(dir, 'data', 'private.jsonl'), 'PRIVATE LEDGER')
  writeFileSync(join(dir, 'unknown.bin'), 'UNKNOWN')
  const ctx = new Context(); let refreshes = 0
  await ctx.use(storage.default); await ctx.use(json, { root: join(home, 'storage') }); await ctx.use(domain, { backend: 'json' })
  let memoryTable, budgetTable
  const facility = { open: async spec => {
    const opened = await ctx.storageDomain.open(spec)
    if (spec.name === 'prompt_tool_soul_memory') memoryTable = opened.table('memories')
    if (spec.name === 'prompt_tool_soul_memory_assisted') budgetTable = opened.table('budgets')
    return opened
  } }
  await ctx.use(Sessions); await ctx.use(MemorySessionDataService)
  const agent = { id: 'user', session: await createLiveSession(ctx, { id: 'upgrade-user' }) }
  const other = await createLiveSession(ctx, { id: 'other-session' })
  const signal = new AbortController().signal
  const history = await createLiveSession(ctx, { id: 'history' })
  const send = (session, text) => session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const selected = send(history, '已授权原文')
  const openOwner = () => openSoulKnowledge(facility, async id => ctx.sessions.get(id))
  let owner = await openOwner()
  await ctx.use(commands.default); ctx.provide('settings', {})
  await ctx.use({ name: 'upgrade-command-test', inject: ['commands'], apply(scope) {
    registerTuiCommand(scope, () => [], () => ({}), async () => ({}), target => target === id ? dir : '', undefined, async () => { refreshes++ }, () => owner)
  } })
  t.after(async () => { await owner.dispose(); await ctx.fiber.dispose() })
  await new Promise(resolve => setImmediate(resolve))
  const run = async request => (await ctx.commands.execute(agent, '/prompt-tool upgrade ' + JSON.stringify({ moduleId: id, ...request }), [], new AbortController().signal)).result
  const runImport = async (name, expectedRevision) => {
    const request = { moduleId: id, sourceDirectory: home, paths: [name, 'private.jsonl'], expectedRevision }
    return (await ctx.commands.execute(agent, '/prompt-tool data-import ' + JSON.stringify(request), [], signal)).result
  }
  writeFileSync(join(home, 'private.jsonl'), 'CONFLICT')
  const manage = async request => {
    const input = { moduleId: id, expectedRevision: owner.status(dir, agent.session.id).revision, ...request }
    const result = (await ctx.commands.execute(agent, '/prompt-tool knowledge ' + JSON.stringify(input), [], signal)).result
    assert.equal(result.kind, 'success', result.text)
    return JSON.parse(result.text)
  }
  const { setModuleEnabled } = await import('../../src/host/config-store.ts')
  await owner.manage(dir, { moduleId: id, action: 'enable', expectedRevision: owner.status(dir, agent.session.id).revision }, agent.session.id, signal,
    () => assert.equal(ctx.sessions.get(agent.session.id), agent.session), () => setModuleEnabled(dirname(dir), id, true))
  const selection = { sessionId: history.id, seqs: [selected.seq] }
  const { source, expectedRevision } = await manage({ action: 'source-preview', ...selection })
  await manage({ action: 'source-confirm', ...selection, expectedRevision })
  const message = send(agent.session, '今后长期使用中文回答')
  await owner.observe(dir, agent.session.id, message.seq)
  const record = await owner.record(dir, agent.session.id, 'record-1', origin => appendSoulLedger(dir, { type: 'fact', text: '长期使用中文回答' }, { sessionId: agent.session.id, signal, origin }), signal)
  assert.equal((await owner.learn(dir, agent.session.id, { text: '长期使用中文回答', layer: 'expression', basis: 'explicit-long-term', ref: record.reference.entryId, expectedRevision: owner.status(dir).learningRevision }, signal)).state, 'adopted')
  const summary = await owner.consolidate(dir, agent.session.id, { expectedRevision: owner.status(dir).consolidationRevision,
    refs: [record.reference.entryId, source.id], text: 'SHARED SUMMARY' }, signal)
  assert.equal(summary.state, 'published')
  const recall = () => owner.withMemory([{ directory: dir, sessionId: other.id }], signal, () =>
    owner.recall(dir, id, other.id, { action: 'recall', query: 'SHARED SUMMARY' }).total)
  assert.equal(await recall(), 1)
  const before = owner.status(dir).binding
  const budgetKey = JSON.stringify([dir, before.moduleIdentity, agent.session.id])
  const limits = { inputTarget: 10, outputTokens: 10, timeoutMs: 10 }
  const reserved = await owner.assisted.reserve(budgetKey, message.data.id, 10, limits)
  assert.equal(reserved.state, 'reserved')
  const reason = '历史失败原因'
  await owner.assisted.settle(budgetKey, reserved.id, 'failed', 120001, 32769, reason)
  const preview = JSON.parse((await run({ action: 'preview' })).text)
  assert.equal(preview.status, 'ready')
  assert.deepEqual(preview.changes.find(change => change.id === prompt.id), { id: prompt.id, before: null, after: prompt })
  assert.equal(selfConfig(parse(preview.candidate)).text, undefined, '保留已有私有骨架，不叠加默认人设')
  assert.ok(preview.changes.some(change => change.id.endsWith('.assistedInputTarget')))
  assert.equal(refreshes, 0)
  const credentials = { expectedRevision: preview.expectedRevision, expectedSourceDigest: preview.expectedSourceDigest, expectedPreviewRevision: preview.expectedPreviewRevision }
  writeFileSync(join(dir, 'unknown.bin'), 'CHANGED')
  assert.equal((await run({ action: 'confirm', ...credentials })).kind, 'error')
  const changed = JSON.parse((await run({ action: 'preview' })).text)
  writeFileSync(join(home, 'reject.md'), 'REJECTED')
  const staleImport = JSON.parse((await runImport('reject.md')).text)
  await manage({ action: 'disable' })
  assert.equal((await runImport('reject.md', staleImport.revision)).kind, 'error')
  assert.equal((await run({ action: 'confirm', expectedRevision: changed.expectedRevision, expectedSourceDigest: changed.expectedSourceDigest, expectedPreviewRevision: changed.expectedPreviewRevision })).kind, 'error', '预览后关闭不能沿旧授权交接')
  await manage({ action: 'enable' })
  const preserved = owner.status(dir).binding, oldDefinition = readModuleDefinitionExport(dir).text
  const { ctx: files, agent: writer } = await startRuleAgent(t)
  const target = (exec, moduleId) => resolveModuleToolTarget(exec, userModulesDir(), () => [id, 'catalog-fixture'], moduleId)
  t.after(registerModuleFileTools(writer.ctx, { target }, () => owner))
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
  assert.deepEqual(owner.status(dir).binding, preserved)
  assert.equal(concurrent.isError, true, '交接尚未提交，不能确认可能随回滚丢失的追加')
  assert.equal(unrelated.value?.appended, true, '其他模块仍可追加')
  assert.equal(readFileSync(join(catalogDir, path), 'utf8'), 'ACK\n')
  assert.deepEqual(JSON.parse((await runImport('reject.md')).text), failedImport, '回滚后导入预览仍有效')
  assert.equal((await append(id)).value?.appended, true)
  assert.equal(readFileSync(join(dir, path), 'utf8'), 'ACK\n', '回滚后重试只写一行')
  const fresh = JSON.parse((await run({ action: 'preview' })).text)
  assert.equal((await run({ action: 'confirm', expectedRevision: fresh.expectedRevision, expectedSourceDigest: fresh.expectedSourceDigest, expectedPreviewRevision: fresh.expectedPreviewRevision })).kind, 'error')
  failure.mock.restore()
  assert.deepEqual(owner.status(dir).binding, preserved, '持久失败恢复原目录身份和完整绑定')
  assert.equal(readModuleDefinitionExport(dir).text, oldDefinition)
  assert.equal((await run({ action: 'confirm', expectedRevision: fresh.expectedRevision, expectedSourceDigest: fresh.expectedSourceDigest, expectedPreviewRevision: fresh.expectedPreviewRevision })).kind, 'success')
  const upgradedLegacy = parse(readModuleDefinitionExport(dir).text)
  assert.deepEqual(upgradedLegacy.rules.find(rule => rule.id === prompt.id), prompt)
  assert.deepEqual(upgradedLegacy.modules, definition.modules)
  assert.equal(upgradedLegacy.moduleConfigs['soul-maintenance'].assistedInputTarget, expectedTarget)
  assert.equal(refreshes, 1)
  assert.equal(owner.status(dir).state, 'bound', '用户确认升级必须保留共享记忆')
  const assertPreserved = previous => {
    const after = owner.status(dir).binding
    assert.notEqual(after.moduleIdentity, previous.moduleIdentity)
    assert.notEqual(after.identity, previous.identity, '模块内记忆目录身份随受控目录交换')
    for (const key of ['generation', 'histories', 'continuity', 'records', 'publications', 'learning']) assert.deepEqual(after[key], previous[key], key)
    assert.equal(after.participants, undefined)
  }
  assertPreserved(preserved)
  const after = owner.status(dir).binding
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.learning(dir, agent.session.id)))[0].state, 'adopted')
  assert.equal(await recall(), 1)
  const upgradedBudgetKey = JSON.stringify([dir, after.assistedIdentity ?? after.moduleIdentity, agent.session.id])
  assert.equal(upgradedBudgetKey, budgetKey)
  assert.equal((await owner.assisted.reserve(upgradedBudgetKey, message.data.id, 10, limits)).state, 'deferred', '升级不能重获已消费回合额度')
  await manage({ action: 'revoke', sourceId: source.id })
  assert.equal(await recall(), 0, '任一证据撤权后，摘要必须同步失效')
  const beforeImport = owner.status(dir).binding, name = 'external.md'
  writeFileSync(join(home, name), 'NEW')
  const importPreview = JSON.parse((await runImport(name)).text)
  assert.deepEqual(importPreview.entries.map(row => row.state), ['create', 'conflict'])
  const result = await runImport(name, importPreview.revision)
  assert.equal(result.kind, 'success', result.text)
  assert.equal(readFileSync(join(dir, 'data', name), 'utf8'), 'NEW')
  assert.equal(readFileSync(join(dir, 'data', 'private.jsonl'), 'utf8'), 'PRIVATE LEDGER')
  assertPreserved(beforeImport)
  const imported = owner.status(dir).binding
  const skipped = JSON.parse((await runImport(name)).text)
  assert.equal(JSON.parse((await runImport(name, skipped.revision)).text).installed, false)
  assert.deepEqual(owner.status(dir).binding, imported)
  const [storedKey, stored] = budgetTable.entries().next().value
  assert.equal(stored.stopped, false)
  await budgetTable.put(storedKey, { ...stored, stopped: true, backlog: [message.data.id], notified: true })
  await owner.dispose()
  owner = await openOwner()
  assert.equal(owner.status(dir).state, 'bound', '重新打开持久域仍保持绑定')
  assert.equal(await recall(), 0, '导入和重启不能恢复已撤销的来源')
  assert.equal((await owner.assisted.reserve(upgradedBudgetKey, message.data.id, 10, limits)).state, 'deferred')
  const next = send(agent.session, '继续整理')
  const resumed = await owner.assisted.reserve(upgradedBudgetKey, next.data.id, 10, limits, agent.session.id)
  assert.equal(resumed.state, 'reserved', resumed.reason)
  const follow = (previousId, sessionId = agent.session.id) => owner.assisted.reserve(upgradedBudgetKey, next.data.id, 10, limits, sessionId, previousId)
  assert.equal((await follow(resumed.id)).state, 'deferred', '未结算不得续批')
  await owner.assisted.settle(upgradedBudgetKey, resumed.id, 'published', 8, 12)
  assert.equal((await follow()).state, 'deferred', '不能再次启动同一根消息')
  assert.equal((await follow('missing')).state, 'deferred')
  assert.equal((await follow(resumed.id, other.id)).state, 'deferred')
  assert.equal((await owner.assisted.reserve('other-key', next.data.id, 10, limits, agent.session.id, resumed.id)).state, 'deferred')
  assert.equal((await owner.assisted.reserve(upgradedBudgetKey, message.data.id, 10, limits, agent.session.id, resumed.id)).state, 'deferred')
  const [continued, replay] = await Promise.all([follow(resumed.id), follow(resumed.id)])
  assert.equal(continued.state, 'reserved', continued.reason)
  assert.equal(replay.state, 'deferred')
  await owner.assisted.settle(upgradedBudgetKey, continued.id, 'failed', 9, 13)
  assert.equal((await follow(continued.id)).state, 'deferred', '失败不得续批')
  assert.equal((await follow(resumed.id)).state, 'deferred', '不能重用更早的成功预约')
  const resumedBudget = owner.assisted.read(upgradedBudgetKey)
  assert.equal(resumedBudget.stopped, false)
  assert.deepEqual(resumedBudget.backlog, [])
  assert.equal(resumedBudget.notified, false)
  assert.equal(resumedBudget.attempts[0].reason, reason)
  assert.equal(resumedBudget.attempts[0].tokens, 32769)
  assert.equal(resumedBudget.attempts[0].elapsedMs, 120001)
  assert.equal(readFileSync(join(dir, 'data', 'SELF.src.md'), 'utf8'), 'USER SKELETON')
  assert.equal(readFileSync(join(dir, 'data', 'private.jsonl'), 'utf8'), 'PRIVATE LEDGER')
  assert.equal(readFileSync(join(dir, 'unknown.bin'), 'utf8'), 'CHANGED')
  writeFileSync(join(dir, 'assets', 'tools.md'), 'USER CUSTOM TOOLS')
  const conflict = JSON.parse((await run({ action: 'preview' })).text)
  assert.equal(conflict.status, 'conflict')
  assert.equal(readFileSync(join(dir, 'assets', 'tools.md'), 'utf8'), 'USER CUSTOM TOOLS')
  agent.session = other
  const [learning] = await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, () => owner.learning(dir, agent.session.id))
  assert.equal(learning.state, 'adopted')
  await manage({ action: 'learning-forget', sourceId: learning.id })
  assert.equal(owner.status(dir).binding.learning.find(row => row.id === learning.id).state, 'forgotten', '共享学习可由另一主会话撤回')
  await manage({ action: 'learning-withdraw', sourceId: learning.id })
  await manage({ action: 'disable' })
  assert.equal(owner.status(dir).binding.continuity.enabled, false)
  renameSync(dir, dir + '-original'); cpSync(dir + '-original', dir, { recursive: true })
  assert.equal(owner.status(dir).state, 'unavailable', '普通目录替换不能沿用受控升级的身份交接')
})

test('共享记忆：旧文件隔离、主会话逐项授权、证据复核与撤权', async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const commands = await import('@deepseek-ai/dsh-commands')
  const { openSoulKnowledge } = await import('../../src/host/soul-knowledge.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { registerTuiCommand } = await import('../../src/runtime/tui.ts')
  const { createSourceRetrievalProvider } = await import('../../src/runtime/source-retrieval.ts')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const ToolRuntime = await import('@deepseek-ai/dsh-tools')
  const SystemPrompt = await import('@deepseek-ai/dsh-system-prompt')
  const NativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const f = fixture(t), ctx = new Context()
  restoreModuleRules(f.dir)
  await ctx.use(storage.default)
  await ctx.use(json, { root: join(f.root, 'storage') })
  await ctx.use(domain, { backend: 'json' })
  const events = [{ seq: 1, type: 'user/message', data: { text: 'HISTORY ONE' } }, { seq: 2, type: 'user/message', data: { text: 'HISTORY TWO' } }]
  let onLoad = async () => {}
  const beta = join(f.root, 'modules', 'beta')
  mkdirSync(beta)
  writeFileSync(join(beta, 'module.yml'), 'id: beta\nmodules: []\nrules: []\n')
  const retired = ['02-soul.jsonl', '02-墨.jsonl', '.soul-ledger-v2.json', '.soul/SELF.md', 'general/old.md', 'projects/old.md']
  const original = JSON.stringify({ type: 'fact', by: 'past', t: '2025-01-01T00:00:00Z', 概要: 'OLD LEDGER' }) + '\n'
  for (const path of retired) {
    mkdirSync(dirname(join(f.dir, 'data', path)), { recursive: true })
    writeFileSync(join(f.dir, 'data', path), original)
  }
  const { readSoulLedger } = await import('../../src/host/soul-ledger.ts')
  assert.equal(readSoulLedger(f.dir).total, 0, '新版不回读原账本')
  const owner = await openSoulKnowledge(ctx.storageDomain, async id => {
    const snapshot = await onLoad(id) ?? events
    return { id, snapshotEvents: () => snapshot }
  })
  t.after(async () => { await owner.dispose(); await ctx.fiber.dispose() })
  await ctx.use(commands.default)
  ctx.provide('settings', {})
  await ctx.use({ name: 'knowledge-command-test', inject: ['commands'], apply(scope) {
    registerTuiCommand(scope, () => [], () => ({}), async () => ({}), id => id === 'alice' ? f.dir : '', undefined, undefined, () => owner)
  } })
  await new Promise(resolve => setImmediate(resolve))
  await ctx.use(Sessions)
  await ctx.use(MemorySessionDataService)
  await ctx.use(SessionProjections)
  await ctx.use(SystemPrompt.default)
  await ctx.use(ToolRuntime.default)
  await ctx.use(NativeRegistry)
  const primary = await createLiveSession(ctx, { id: 'session-a' })
  const other = await createLiveSession(ctx, { id: 'other-session' })
  const agent = { id: 'user', session: primary }
  agent.ctx = createScope(ctx, agent).ctx
  assert.ok(ctx.commands.find(agent, 'prompt-tool'), '用户命令必须正式注册')
  const upgrade = (await ctx.commands.execute(agent, '/prompt-tool upgrade ' + JSON.stringify({ moduleId: 'missing', action: 'preview' }), [], new AbortController().signal)).result
  assert.match(upgrade.text, /升级.*模块|模块.*升级/, '升级命令必须走用户专用入口并校验目标')
  const run = async request => (await ctx.commands.execute(agent, '/prompt-tool knowledge ' + JSON.stringify(request), [], new AbortController().signal)).result
  const currentRevision = () => owner.status(f.dir, agent.session.id).revision
  const host = { target: (exec, id) => resolveModuleToolTarget(exec, join(f.root, 'modules'), () => ['alice', 'beta'], id) }
  registerModuleFileTools(agent.ctx, host, () => owner)
  const { registerSoulLedgerTools } = await import('../../src/runtime/soul-ledger-tools.ts')
  registerSoulLedgerTools(agent.ctx, host, () => owner)
  const retrieval = createSourceRetrievalProvider(host, async id => { await onLoad(id); return { id, snapshotEvents: () => events } }, () => owner)
  writeFileSync(join(f.dir, 'data', 'current.md'), 'CURRENT ＤＯＣＵＭＥＮＴ\nCURRENT DOCUMENT')
  const offRetrieval = retrieval.mount(agent.ctx, { paths: ['data/02-soul.jsonl', 'data/'], sessions: ['old'] }, { agent, sourceModuleId: 'alice', sourceModuleDir: f.dir })
  t.after(offRetrieval)
  const child = {}
  createScope(ctx, child, { parent: agent })
  assert.equal(ctx.tools.get('search_sources', child), undefined, '子代理不继承父代理的检索来源')
  const searchDescription = () => ctx.tools.get('search_sources', agent).description
  assert.match(searchDescription(), /alice/, 'SELF 未初始化时也能确认检索模块 ID')
  const removeBeta = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, { agent, sourceModuleId: 'beta', sourceModuleDir: beta })
  assert.match(searchDescription(), /beta/)
  removeBeta()
  assert.doesNotMatch(searchDescription(), /beta/)
  await new Promise(resolve => setImmediate(resolve))
  let calls = 0
  const call = async (name, args) => (await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'knowledge-' + ++calls, name, arguments: JSON.stringify({ moduleId: 'alice', ...args }) }], agent, signal: new AbortController().signal })).results[0].result
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.isError, false, JSON.stringify(result)); return result.value }
  const { registerManageSoulTool } = await import('../../src/runtime/manage-soul.ts')
  let upgradeRead = false
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const variables = await openSessionVariables(ctx.storageDomain)
  t.after(() => variables.dispose())
  registerManageSoulTool(agent.ctx, host, { status: () => ({}), check: () => { upgradeRead = true; return { upgrade: { files: [{ content: 'PRIVATE UPGRADE' }] } } } }, () => variables, () => owner)
  const knowledge = async (action, args = {}) => {
    const result = await run({ moduleId: 'alice', action, ...args })
    assert.equal(result.kind, 'success', result.text)
    return JSON.parse(result.text)
  }
  assert.equal((await knowledge('status')).continuity?.nextAction, undefined)
  const disabled = (await ok('manage_soul', { action: 'status' })).knowledge.continuity
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.participating, false)
  assert.equal(disabled.nextAction, undefined)
  for (const meta of [{ origin: 'subagent' }, { delegationDepth: 1 }]) {
    agent.session = await createLiveSession(ctx, { id: meta.origin ?? 'delegated', meta })
    assert.equal((await run({ moduleId: 'alice', action: 'enable', expectedRevision: currentRevision() })).kind, 'error')
  }
  agent.session = primary
  assert.equal(owner.status(f.dir).state, 'unbound')
  assert.equal((await run({ moduleId: 'alice', action: 'enable', expectedRevision: currentRevision() })).kind, 'error')
  const { setModuleEnabled } = await import('../../src/host/config-store.ts')
  await owner.manage(f.dir, { moduleId: 'alice', action: 'enable', expectedRevision: currentRevision() }, agent.session.id, new AbortController().signal,
    () => assert.equal(ctx.sessions.get(agent.session.id), agent.session), () => setModuleEnabled(dirname(f.dir), 'alice', true))
  const status = await knowledge('status')
  assert.equal(status.continuity.participating, true)
  assert.equal(Object.hasOwn(status, 'binding'), false)
  assert.equal((await ok('soul_ledger', { action: 'list' })).total, 0)
  assert.deepEqual((await knowledge('sources')).histories, [])
  for (const path of [...retired, 'soul-ledger.jsonl', '.soul/overview.md']) {
    assert.equal((await call('module_read', { path: 'data/' + path })).isError, true, path)
    assert.equal((await call('module_append', { path: 'data/' + path, content: 'LEAK' })).isError, true, path)
  }
  assert.equal((await call('manage_soul', { action: 'check', includeUpgrade: true })).isError, true, '模型升级预览不能泄露受控记忆正文')
  assert.equal(upgradeRead, false, '必须在生成含正文升级候选之前拒绝')
  assert.deepEqual((await ok('search_sources', { query: 'OLD LEDGER' })).hits, [])
  const { hits } = await ok('search_sources', { query: 'CURRENT DOCUMENT', limit: 1 })
  assert.deepEqual(hits.map(hit => hit.match), ['exact'], '优先返回精确命中，归一化命中不能提前占满名额')
  assert.equal((await ok('open_reference', { reference: hits[0].reference })).content, 'CURRENT DOCUMENT')
  const unknown = await call('search_sources', { moduleId: 'missing', query: 'CHANGED' })
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /alice/)
  assert.doesNotMatch(unknown.content[0].text, /beta/, '未提供检索的模块不进入候选')
  const selection = { sessionId: 'old', seqs: [1] }
  for (const action of ['preview', 'confirm', 'bind', 'project', 'legacy-list', 'legacy-preview', 'legacy-confirm', 'legacy-revoke']) {
    assert.equal((await run({ moduleId: 'alice', action })).kind, 'error', action)
  }
  for (const invalid of [{ ...selection, scope: 'general' }, { path: 'general/old.md' }, { ...selection, seqs: [1, 3] }]) {
    assert.equal((await run({ moduleId: 'alice', action: 'source-preview', ...invalid })).kind, 'error')
  }
  const preview = await knowledge('source-preview', selection)
  const confirm = { moduleId: 'alice', action: 'source-confirm', ...selection, expectedRevision: preview.expectedRevision }
  agent.session = other
  assert.equal((await run(confirm)).kind, 'error', '不能确认其他会话的预览')
  agent.session = primary
  assert.equal((await call('manage_soul', confirm)).isError, true)
  onLoad = async () => [{ ...events[0], data: { text: 'CHANGED' } }]
  assert.equal((await run(confirm)).kind, 'error', '预览后证据变更不能沿用授权')
  onLoad = async () => {}
  assert.deepEqual((await ok('search_sources', { query: 'HISTORY ONE' })).hits, [])
  const select = async selection => {
    const preview = await knowledge('source-preview', selection)
    assert.equal(preview.state, 'source-preview')
    await knowledge('source-confirm', { ...selection, expectedRevision: preview.expectedRevision })
    return preview.source.id
  }
  const oldSource = await select(selection)
  const historyHit = (await ok('search_sources', { query: 'HISTORY ONE' })).hits[0]
  assert.equal(historyHit.reference.kind, 'session')
  assert.deepEqual((await ok('search_sources', { query: 'HISTORY TWO' })).hits, [], '未选择历史事件不扫描')
  const temporary = await select({ sessionId: 'temporary', seqs: [2] })
  await knowledge('revoke', { sourceId: temporary, expectedRevision: currentRevision() })
  assert.deepEqual((await ok('search_sources', { query: 'HISTORY TWO' })).hits, [])
  await select({ sessionId: 'old', seqs: [2] })
  await select({ sessionId: 'later', seqs: [1] })
  const second = (await ok('search_sources', { query: 'HISTORY TWO' })).hits[0]
  onLoad = async id => id === 'old' ? events.slice(0, 1) : events
  assert.equal((await ok('search_sources', { query: 'HISTORY ONE' })).hits.length, 2, '缺失其他事件不阻断已核实的命中')
  assert.equal((await ok('open_reference', { reference: historyHit.reference })).content, historyHit.content)
  assert.equal((await call('open_reference', { reference: second.reference })).isError, true, '仍须拒绝缺失事件本身')
  onLoad = async id => { if (id === 'old') throw new Error('fixture: storage unavailable') }
  assert.deepEqual((await ok('search_sources', { query: 'HISTORY ONE' })).hits.map(hit => hit.reference.sessionId), ['later'])
  assert.equal((await call('open_reference', { reference: historyHit.reference })).isError, true)
  let laterLoads = 0
  onLoad = async id => {
    if (id === 'later' && ++laterLoads === 2) {
      onLoad = async () => {}
      assert.equal((await run({ moduleId: 'alice', action: 'revoke', sourceId: oldSource, expectedRevision: currentRevision() })).kind, 'success')
    }
  }
  assert.equal((await call('search_sources', { query: 'HISTORY ONE', limit: 50 })).isError, true, '异步期间撤销seq1，seq2仍可读也不能返回旧seq1')
  assert.equal((await call('open_reference', { reference: historyHit.reference })).isError, true)
  const { renderSoulSelf } = await import('../../src/host/soul-self.ts')
  writeFileSync(join(f.dir, 'data', 'SELF.src.md'), 'USER SKELETON')
  const self = renderSoulSelf(f.dir, agent)
  assert.match(self, /USER SKELETON/)
  assert.match(self, /moduleId.*alice/)
  assert.doesNotMatch(self, /OLD LEDGER/)
  for (const path of retired) assert.equal(readFileSync(join(f.dir, 'data', path), 'utf8'), original, path)
  const { memoryRoot } = await import('../../src/host/soul-root.ts')
  const root = memoryRoot(f.dir)
  renameSync(root, root + '-moved')
  mkdirSync(root)
  assert.equal(owner.status(f.dir).state, 'unavailable')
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
  const { loadKnowledgeSession } = await import('../../src/runtime/soul-knowledge.ts')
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

  const { appendSoulLedger, readSoulLedger } = await import('../../src/host/soul-ledger.ts')
  appendSoulLedger(f.dir, { type: 'fact', text: '保存记录' }, { sessionId: 'owner' })
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/.soul-ledger.json', content: 'x' }, {}))
  assert.equal(readSoulLedger(f.dir).total, 1)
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
