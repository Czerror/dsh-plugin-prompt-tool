import { randomUUID } from 'node:crypto'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import Sessions from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isolatedHome, tempDir } from '../fixtures/host-harness.mjs'
import { startRuleAgent } from '../fixtures/live-rule-agent.mjs'
import { registerModuleFileTools } from '../../src/runtime/module-file-tools.ts'
import { resolveModuleToolTarget } from '../../src/runtime/module-tool-target.ts'

async function seedLegacyBinding(storage, dir, root, sessions, read = ['old.md'], privateEvents = []) {
  const { definition } = await import('../../src/host/soul-binding.ts')
  const { canonicalDirectory, directoryKey, revisionOf } = await import('../../src/host/module-write.ts')
  const { identity } = await import('../../src/host/soul-root.ts')
  const { createProjectIdentities } = await import('../../src/host/soul-project-identity.ts')
  const { readSoulLedgerProjection } = await import('../../src/host/soul-ledger.ts')
  const directory = canonicalDirectory(dir), write = ['general', 'projects']
  for (const path of write) mkdirSync(join(root, path), { recursive: true })
  const domain = await storage.open(definition), identities = createProjectIdentities(() => {})
  try {
    const projects = []
    for (const [sessionId, path] of Object.entries(sessions)) projects.push({ sessionId, ...await identities.prepare(path) })
    const scope = projects[0].identity, path = 'old.md', rootIdentity = identity(root)
    const id = revisionOf(JSON.stringify([rootIdentity, path]))
    const version = revisionOf(readFileSync(join(root, path), 'utf8'))
    const entryId = readSoulLedgerProjection(dir).entries[0].id
    const seqs = privateEvents.map(event => event.seq), sessionId = 'private-history'
    const histories = privateEvents.length ? [{ id: revisionOf(JSON.stringify([sessionId, seqs])), sessionId, seqs, scope,
      versions: privateEvents.map(event => revisionOf(JSON.stringify(event))), revoked: false }] : []
    await domain.table('bindings').put(revisionOf(directoryKey(directory)), {
      directory, moduleIdentity: identity(directory), root: canonicalDirectory(root), identity: rootIdentity,
      read, write: privateEvents.length ? [] : write, revision: revisionOf(randomUUID()), generation: randomUUID(), projects, histories,
      sources: [{ id, path, scope, version, revoked: false }], legacy: [{ entryId, scope, revoked: false }],
    })
  } finally { identities.dispose(); await domain.close() }
}

test('用户升级与资料导入：预览校验、私有资产和旧授权保留、失败回滚', { timeout: 30000 }, async t => {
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
  delete maintenance.with.assistedInputTarget
  const selfConfig = value => value.rules.flatMap(rule => rule.then).find(action => action.config?.fill === 'soul-self-changes').config
  delete selfConfig(current).text
  current.id = 'catalog-fixture'
  cpSync(seed, catalogDir, { recursive: true })
  writeFileSync(join(catalogDir, 'module.yml'), stringify(current))
  restoreModuleRules(catalogDir)
  const upgrade = await readSoulUpgradePreview(catalogDir)
  assert.equal(upgrade.status, 'ready')
  const upgraded = parse(upgrade.candidate)
  assert.ok(selfConfig(upgraded).text?.trim(), '旧包未带私有骨架时，升级保留可用的默认人设')
  assert.equal(upgraded.capabilities.find(row => row.use === maintenance.use).with.assistedInputTarget, expectedTarget)
  assert.equal(upgraded.moduleConfigs, undefined)
  const id = 'upgrade-fixture', dir = join(userModulesDir(), id)
  mkdirSync(userModulesDir(), { recursive: true }); cpSync(seed, dir, { recursive: true })
  const definition = parse(readFileSync(join(dir, 'module.yml'), 'utf8'))
  delete selfConfig(definition).text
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
  await ctx.plugin(storage.default); await ctx.plugin(json, { root: join(home, 'storage') }); await ctx.plugin(domain, { backend: 'json' })
  const events = []
  let bindingTable
  const facility = { open: async spec => { const opened = await ctx.storageDomain.open(spec); if (spec.name === 'prompt_tool_soul_knowledge') bindingTable = opened.table('bindings'); return opened } }
  await ctx.plugin(Sessions); await ctx.plugin(MemorySessionDataService)
  const agent = { id: 'user', session: await createLiveSession(ctx, { id: 'upgrade-user' }) }
  const signal = new AbortController().signal, project = join(home, 'project'), root = join(home, 'knowledge')
  mkdirSync(project); mkdirSync(root)
  writeFileSync(join(root, 'old.md'), 'AUTHORIZED SOURCE')
  appendSoulLedger(dir, { type: 'fact', text: 'PRE-BINDING' }, { sessionId: agent.session.id, signal })
  const privateEvents = [1, 2].map(seq => ({ seq, type: 'user/message', data: { text: 'PRIVATE ' + seq } }))
  await seedLegacyBinding(ctx.storageDomain, dir, root, { [agent.session.id]: project })
  const openOwner = () => openSoulKnowledge(facility, async id => ({ id, snapshotEvents: () => id === 'private-history' ? privateEvents : events }))
  let owner = await openOwner()
  await ctx.plugin(commands.default); ctx.provide('settings', {})
  await ctx.plugin({ name: 'upgrade-command-test', inject: ['commands'], apply(scope) {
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
  const importData = async name => {
    writeFileSync(join(home, name), 'NEW')
    const before = owner.status(dir).binding
    const preview = JSON.parse((await runImport(name)).text)
    assert.deepEqual(preview.entries.map(row => row.state), ['create', 'conflict'])
    const result = await runImport(name, preview.revision)
    assert.equal(result.kind, 'success', result.text)
    assert.equal(readFileSync(join(dir, 'data', name), 'utf8'), 'NEW')
    assert.equal(readFileSync(join(dir, 'data', 'private.jsonl'), 'utf8'), 'PRIVATE LEDGER')
    const after = owner.status(dir)
    assert.equal(after.state, 'bound', after.reason)
    for (const key of ['read', 'write', 'sources', 'projects', 'continuity', 'participants', 'records']) assert.deepEqual(after.binding[key], before[key], key)
    await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, () => {
      assert.deepEqual(owner.sources(dir, agent.session.id).documents.map(row => row.path), ['old.md'])
      assert.equal(owner.learning(dir, agent.session.id)[0].state, 'adopted')
    })
    const skipped = JSON.parse((await runImport(name)).text)
    assert.equal(JSON.parse((await runImport(name, skipped.revision)).text).installed, false)
    assert.deepEqual(owner.status(dir).binding, after.binding)
  }
  const manage = (request, sessionId = agent.session.id) => owner.manage(dir, { moduleId: id, ...request, expectedRevision: owner.status(dir, sessionId).revision }, sessionId, signal)
  await manage({ action: 'enable' })
  events.push({ seq: 0, type: 'user/message', time: Date.now() + 1, data: { id: 'human-1', source: { kind: 'user' }, content: [{ type: 'text', text: '今后长期使用中文回答' }] } })
  await owner.observe(dir, agent.session.id, 0)
  const record = await owner.record(dir, agent.session.id, 'record-1', origin => appendSoulLedger(dir, { type: 'fact', text: '长期使用中文回答' }, { sessionId: agent.session.id, signal, origin }), signal)
  const list = (await ctx.commands.execute(agent, '/prompt-tool knowledge ' + JSON.stringify({ moduleId: id, action: 'legacy-list' }), [], signal)).result
  assert.equal(list.kind, 'success', list.text)
  const old = JSON.parse(list.text)
  assert.equal(old.total, 1, '受控来源不能按旧账重新授权')
  assert.deepEqual(old.entries[0].scopes, ['project'])
  assert.equal((await owner.learn(dir, agent.session.id, { text: '长期使用中文回答', layer: 'expression', basis: 'explicit-long-term', ref: record.reference.entryId, expectedRevision: owner.status(dir).learningRevision }, signal)).state, 'adopted')
  const before = owner.status(dir).binding
  const budgetKey = JSON.stringify([dir, before.moduleIdentity, agent.session.id])
  renameSync(root, root + '-offline')
  try {
    await owner.withProject([{ directory: dir, sessionId: agent.session.id }], signal, () => {
      assert.equal(owner.learning(dir, agent.session.id)[0].state, 'adopted', '旧外部库离线不阻断正式记忆')
      assert.deepEqual(owner.sources(dir, agent.session.id).documents, [], '不能回退到旧库目录下未核验的文件')
    })
  } finally { renameSync(root + '-offline', root) }
  const limits = { inputTarget: 10, outputTokens: 10, timeoutMs: 10, sessionTokens: 100, sessionMs: 100, backlogTurns: 2 }
  assert.equal((await owner.assisted.reserve(budgetKey, 'human-1', 10, limits)).state, 'reserved')
  const preview = JSON.parse((await run({ action: 'preview' })).text)
  assert.equal(preview.status, 'ready')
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
  const failure = t.mock.method(bindingTable, 'put', async () => {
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
  assert.deepEqual(upgradedLegacy.modules, definition.modules)
  assert.equal(upgradedLegacy.moduleConfigs['soul-maintenance'].assistedInputTarget, expectedTarget)
  assert.equal(refreshes, 1)
  assert.equal(owner.status(dir).state, 'bound', '用户确认升级必须保留旧授权')
  const after = owner.status(dir).binding
  for (const key of ['root', 'identity', 'read', 'write', 'generation', 'sources', 'projects', 'histories', 'continuity', 'participants', 'records', 'publications', 'learning']) assert.deepEqual(after[key], preserved[key], key)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.learning(dir, agent.session.id)))[0].state, 'adopted')
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents[0].content, 'AUTHORIZED SOURCE')
  const upgradedBudgetKey = JSON.stringify([dir, after.assistedIdentity ?? after.moduleIdentity, agent.session.id])
  assert.equal(upgradedBudgetKey, budgetKey)
  assert.equal((await owner.assisted.reserve(upgradedBudgetKey, 'human-1', 10, limits)).state, 'deferred', '升级不能重获已消费回合额度')
  await importData('external.md')
  await owner.dispose()
  owner = await openOwner()
  assert.equal(owner.status(dir).state, 'bound', '重新打开持久域仍保持绑定')
  assert.deepEqual([...owner.legacyIds(dir, agent.session.id)], [old.entries[0].id], '升级、导入、重启后仍保留原有旧账授权')
  assert.equal((await owner.assisted.reserve(upgradedBudgetKey, 'human-1', 10, limits)).state, 'deferred')
  assert.equal(readFileSync(join(dir, 'data', 'SELF.src.md'), 'utf8'), 'USER SKELETON')
  assert.equal(readFileSync(join(dir, 'data', 'private.jsonl'), 'utf8'), 'PRIVATE LEDGER')
  assert.equal(readFileSync(join(dir, 'unknown.bin'), 'utf8'), 'CHANGED')
  writeFileSync(join(dir, 'data', 'old.md'), 'INTERNAL SOURCE')
  writeFileSync(join(dir, 'data', 'shared.md'), 'SHARED SOURCE')
  const other = join(home, 'other-project')
  mkdirSync(other)
  await owner.dispose()
  await seedLegacyBinding(ctx.storageDomain, dir, join(dir, 'data'), { [agent.session.id]: project, 'other-session': other }, ['old.md', 'shared.md'], privateEvents)
  owner = await openOwner()
  await manage({ action: 'enable' })
  const shared = { path: 'shared.md', scope: 'general' }
  const { source } = await manage({ action: 'source-preview', ...shared })
  await manage({ action: 'source-confirm', ...shared })
  events.push({ seq: 1, type: 'user/message', time: Date.now() + 1, data: { id: 'human-2', source: { kind: 'user' }, content: [{ type: 'text', text: '今后长期先给结论' }] } })
  await owner.observe(dir, agent.session.id, 1)
  const internalRecord = await owner.record(dir, agent.session.id, 'record-2', origin => appendSoulLedger(dir, { type: 'fact', text: '先给结论' }, { sessionId: agent.session.id, signal, origin }), signal)
  assert.equal((await owner.learn(dir, agent.session.id, { text: '先给结论', layer: 'expression', basis: 'explicit-long-term', ref: internalRecord.reference.entryId, expectedRevision: owner.status(dir).learningRevision }, signal)).state, 'adopted')
  const internalBefore = owner.status(dir).binding
  const internalPreview = JSON.parse((await run({ action: 'preview' })).text)
  assert.equal((await run({ action: 'confirm', expectedRevision: internalPreview.expectedRevision, expectedSourceDigest: internalPreview.expectedSourceDigest, expectedPreviewRevision: internalPreview.expectedPreviewRevision })).kind, 'success')
  const internalAfter = owner.status(dir).binding
  assert.notEqual(internalAfter.identity, internalBefore.identity, '模块内根身份随受控目录交换')
  for (const key of ['root', 'read', 'write', 'generation', 'sources', 'projects', 'histories', 'continuity', 'participants', 'records', 'learning']) assert.deepEqual(internalAfter[key], internalBefore[key], key)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents[0].content, 'INTERNAL SOURCE')
  const sources = sessionId => manage({ action: 'sources' }, sessionId).then(result => result.documents.map(row => row.path))
  assert.deepEqual(await sources('other-session'), ['shared.md'])
  await manage({ action: 'revoke', sourceId: source.id })
  await importData('internal.md')
  assert.deepEqual(await sources('other-session'), [])
  await manage({ action: 'revoke', sourceId: internalAfter.sources[0].id })
  assert.deepEqual(await sources(agent.session.id), [])
  await owner.dispose()
  owner = await openOwner()
  assert.equal(owner.status(dir).state, 'bound')
  assert.deepEqual(await sources(agent.session.id), [], '导入和重启不能恢复已撤销来源')
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.learning(dir, agent.session.id)))[0].state, 'adopted')
  writeFileSync(join(dir, 'assets', 'tools.md'), 'USER CUSTOM TOOLS')
  const conflict = JSON.parse((await run({ action: 'preview' })).text)
  assert.equal(conflict.status, 'conflict')
  assert.equal(readFileSync(join(dir, 'assets', 'tools.md'), 'utf8'), 'USER CUSTOM TOOLS')
  const learningId = (await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.learning(dir, agent.session.id)))[0].id
  const { binding, consolidationRevision } = owner.status(dir)
  const summary = await owner.consolidate(dir, agent.session.id, { expectedRevision: consolidationRevision,
    refs: [internalRecord.reference.entryId, binding.histories[0].id], text: 'PRIVATE SUMMARY' }, signal)
  assert.equal(summary.state, 'published')
  const recall = sessionId => owner.withProject([{ directory: dir, sessionId }], signal, () =>
    owner.recall(dir, id, sessionId, { action: 'recall', query: 'PRIVATE SUMMARY' }).total)
  assert.equal(await recall(agent.session.id), 1)
  assert.equal(await recall('other-session'), 0, '私有会话的摘要不能扩大原文的项目权限')
  for (const seqs of [[1], [2, 1]]) {
    await assert.rejects(manage({ action: 'source-preview', scope: 'general', sessionId: 'private-history', seqs }))
  }
  renameSync(project, project + '-missing')
  await owner.withProject([{ directory: dir, sessionId: agent.session.id }], signal, () => {
    assert.equal(owner.learning(dir, agent.session.id)[0].id, learningId, '旧项目目录丢失不能阻断共享记忆')
    assert.equal(owner.legacyIds(dir, agent.session.id).size, 0, '失去旧目录身份的项目授权不再可用')
  })
  await manage({ action: 'learning-forget', sourceId: learningId }, 'other-session')
  assert.equal(owner.status(dir).binding.learning.find(row => row.id === learningId).state, 'forgotten', '已共享学习可由另一项目的主会话撤回')
  const forgotten = await Promise.allSettled([manage({ action: 'learning-forget', sourceId: learningId })])
  const withdrawn = await Promise.allSettled([manage({ action: 'learning-withdraw', sourceId: learningId })])
  const disabled = await Promise.allSettled([manage({ action: 'disable' })])
  assert.deepEqual([...forgotten, ...withdrawn, ...disabled].map(row => row.status), ['fulfilled', 'fulfilled', 'fulfilled'], '项目丢失仍允许遗忘、撤回和停用')
  assert.equal(owner.status(dir).binding.continuity.enabled, false)
  renameSync(dir, dir + '-original'); cpSync(dir + '-original', dir, { recursive: true })
  assert.equal(owner.status(dir).state, 'unavailable', '普通目录替换不能沿用受控升级的身份交接')
})

test('旧授权兼容：拒绝建库与选项目，保留来源和旧账边界，撤权不改原文', async t => {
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
  await ctx.plugin(storage.default)
  await ctx.plugin(json, { root: join(f.root, 'storage') })
  await ctx.plugin(domain, { backend: 'json' })
  const events = [{ seq: 1, type: 'user/message', data: { text: 'HISTORY ONE' } }, { seq: 2, type: 'user/message', data: { text: 'HISTORY TWO' } }]
  let onLoad = async () => {}
  const beta = join(f.root, 'modules', 'beta')
  mkdirSync(beta)
  writeFileSync(join(beta, 'module.yml'), 'id: beta\nmodules: []\nrules: []\n')
  const alias = join(f.root, 'modules', 'BETA')
  const root = join(existsSync(alias) ? alias : beta, 'data')
  mkdirSync(root)
  writeFileSync(join(root, 'old.md'), 'CHANGED')
  writeFileSync(join(root, 'shared.md'), 'NEW SOURCE')
  writeFileSync(join(root, 'SELF.src.md'), 'MY SELF')
  writeFileSync(join(root, '02-soul.jsonl'), 'OLD LEDGER')
  const { appendSoulLedger } = await import('../../src/host/soul-ledger.ts')
  const ledgerPath = join(f.dir, 'data', '02-soul.jsonl')
  for (const text of ['FIRST LEGACY', 'SECOND LEGACY']) appendSoulLedger(f.dir, { type: 'fact', text, ref: 'general' }, { sessionId: 'past' })
  const original = readFileSync(ledgerPath)
  const projectDirectory = join(f.root, 'project')
  mkdirSync(projectDirectory)
  const unrelatedProject = join(f.root, 'unrelated-project')
  mkdirSync(unrelatedProject)
  await seedLegacyBinding(ctx.storageDomain, f.dir, root, { 'session-a': projectDirectory, 'other-session': unrelatedProject }, ['old.md', 'shared.md'])
  const owner = await openSoulKnowledge(ctx.storageDomain, async id => {
    const snapshot = await onLoad(id) ?? events
    return { id, snapshotEvents: () => snapshot }
  })
  t.after(async () => { await owner.dispose(); await ctx.fiber.dispose() })
  await ctx.plugin(commands.default)
  ctx.provide('settings', {})
  await ctx.plugin({ name: 'knowledge-command-test', inject: ['commands'], apply(scope) {
    registerTuiCommand(scope, () => [], () => ({}), async () => ({}), id => id === 'alice' ? f.dir : '', undefined, undefined, () => owner)
  } })
  await new Promise(resolve => setImmediate(resolve))
  await ctx.plugin(Sessions)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt.default)
  await ctx.plugin(ToolRuntime.default)
  await ctx.plugin(NativeRegistry)
  const primary = await createLiveSession(ctx, { id: 'session-a', meta: { cwd: unrelatedProject } })
  const other = await createLiveSession(ctx, { id: 'other-session', meta: { cwd: projectDirectory } })
  const agent = { id: 'user', session: other }
  agent.ctx = createScope(ctx, agent).ctx
  assert.ok(ctx.commands.find(agent, 'prompt-tool'), '用户命令必须正式注册')
  const upgrade = (await ctx.commands.execute(agent, '/prompt-tool upgrade ' + JSON.stringify({ moduleId: 'missing', action: 'preview' }), [], new AbortController().signal)).result
  assert.match(upgrade.text, /升级.*模块|模块.*升级/, '升级命令必须走用户专用入口并校验目标')
  const run = async request => (await ctx.commands.execute(agent, '/prompt-tool knowledge ' + JSON.stringify(request), [], new AbortController().signal)).result
  assert.equal(owner.status(f.dir).state, 'bound')
  const currentRevision = () => owner.status(f.dir, agent.session.id).revision
  const request = { moduleId: 'alice', action: 'preview', root, read: ['old.md'], write: ['general', 'projects'] }
  for (const removed of [request, { ...request, action: 'confirm', expectedRevision: currentRevision() },
    { moduleId: 'alice', action: 'bind', expectedRevision: currentRevision() },
    { moduleId: 'alice', action: 'project', projectDirectory, expectedRevision: currentRevision() }]) {
    assert.equal((await run(removed)).kind, 'error', removed.action)
  }
  const host = { target: (exec, id) => resolveModuleToolTarget(exec, join(f.root, 'modules'), () => ['alice', 'beta'], id) }
  registerModuleFileTools(agent.ctx, host, () => owner)
  const { registerSoulLedgerTools } = await import('../../src/runtime/soul-ledger-tools.ts')
  registerSoulLedgerTools(agent.ctx, host, () => owner)
  const retrieval = createSourceRetrievalProvider(host, async id => { await onLoad(id); return { id, snapshotEvents: () => events } }, () => owner)
  const offRetrieval = retrieval.mount(agent.ctx, { paths: [], sessions: ['old'] }, { agent, sourceModuleId: 'alice', sourceModuleDir: f.dir })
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
  mkdirSync(join(f.dir, 'data', '.soul'), { recursive: true })
  writeFileSync(join(f.dir, 'data', '.soul', 'SELF.md'), 'OLD DERIVED PRIVATE')
  assert.equal((await call('module_read', { path: 'data/02-soul.jsonl' })).isError, true, '外部根不能使原账本退回普通文件')
  assert.equal((await call('module_read', { path: 'data/.soul/SELF.md' })).isError, true, '旧SELF快照同受控')
  const { registerManageSoulTool } = await import('../../src/runtime/manage-soul.ts')
  let upgradeRead = false
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const variables = await openSessionVariables(ctx.storageDomain)
  t.after(() => variables.dispose())
  registerManageSoulTool(agent.ctx, host, { status: () => ({}), check: () => { upgradeRead = true; return { upgrade: { files: [{ content: 'PRIVATE UPGRADE' }] } } } }, () => variables, () => owner)
  assert.equal((await call('manage_soul', { action: 'check', includeUpgrade: true })).isError, true, '模型升级预览不能泄露已绑定资料正文')
  assert.equal(upgradeRead, false, '必须在生成含正文升级候选之前拒绝')
  assert.equal((await call('soul_ledger', { action: 'list' })).isError, true, '旧账项目授权不能跨会话泄露')
  assert.equal((await call('module_read', { moduleId: 'beta', path: 'data/old.md' })).isError, true, '未绑定模块也不能绕过其他模块登记的根')
  assert.equal((await call('module_append', { moduleId: 'beta', path: 'data/old.md', content: 'LEAK' })).isError, true)
  assert.deepEqual((await ok('search_sources', { query: 'CHANGED' })).hits, [])
  const unknown = await call('search_sources', { moduleId: 'missing', query: 'CHANGED' })
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /alice/)
  assert.doesNotMatch(unknown.content[0].text, /beta/, '未提供检索的模块不进入候选')
  agent.session = primary
  const knowledge = async (action, args = {}) => {
    const result = await run({ moduleId: 'alice', action, ...args })
    assert.equal(result.kind, 'success', result.text)
    return JSON.parse(result.text)
  }
  assert.equal((await knowledge('status')).continuity?.nextAction, 'enable')
  const disabled = (await ok('manage_soul', { action: 'status' })).knowledge.continuity
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.participating, false)
  assert.equal(disabled.nextAction, 'enable')
  assert.equal((await run({ moduleId: 'alice', action: 'enable', expectedRevision: currentRevision() })).kind, 'success')
  assert.equal((await knowledge('status')).continuity.participating, true)
  assert.equal(owner.status(f.dir).binding.continuity.enabled, true)
  const assertProjectControl = owner.control(f.dir)
  renameSync(projectDirectory, projectDirectory + '-original')
  mkdirSync(projectDirectory)
  assert.throws(() => owner.sources(f.dir, 'session-a'), /身份|准备/)
  assert.throws(assertProjectControl, /变化/, '项目身份替换立即使控制凭据失效')
  renameSync(projectDirectory, projectDirectory + '-replacement')
  renameSync(projectDirectory + '-original', projectDirectory)
  await owner.withEvidence([{ directory: f.dir, sessionId: 'session-a' }], undefined, () => {})
  assert.throws(assertProjectControl, /变化/, '恢复原目录也不能恢复旧控制凭据')
  renameSync(unrelatedProject, unrelatedProject + '-moved')
  await owner.withEvidence([{ directory: f.dir, sessionId: 'session-a' }], undefined, () => {})
  owner.control(f.dir, 'session-a')()
  assert.equal((await owner.withEvidence([{ directory: f.dir, sessionId: 'session-a' }], undefined, () => owner.sources(f.dir, 'session-a'))).state, 'ready', '其他会话项目丢失不阻止当前合法项目')
  assert.equal((await call('module_read', { path: 'memory.md' })).isError, false, '文件工具按真实会话准备，不受其他项目丢失影响')
  renameSync(unrelatedProject + '-moved', unrelatedProject)
  const select = async selection => {
    const request = { moduleId: 'alice', action: 'source-preview', scope: 'general', ...selection }
    const preview = JSON.parse((await run(request)).text)
    assert.equal(preview.state, 'source-preview')
    assert.equal((await run({ ...request, action: 'source-confirm', expectedRevision: preview.expectedRevision })).kind, 'success')
    return preview.source.id
  }
  const selected = owner.status(f.dir).binding.sources[0].id
  const previewFile = { moduleId: 'alice', action: 'source-preview', scope: 'general', path: 'shared.md' }
  assert.equal((await run({ ...previewFile, scope: 'project' })).kind, 'error')
  assert.equal((await run({ ...previewFile, path: 'old.md' })).kind, 'error', '旧项目文件不能改为通用授权')
  const hit = (await ok('search_sources', { query: 'CHANGED' })).hits[0]
  assert.equal(hit.reference.kind, 'knowledge')
  assert.equal((await ok('open_reference', { reference: hit.reference })).content, 'CHANGED', 'cwd 不改变历史授权')
  assert.deepEqual((await owner.withEvidence([{ directory: f.dir, sessionId: 'other-session' }], undefined, () => owner.sources(f.dir, 'other-session'))).documents, [], '其他项目不能取得旧项目资料')
  const listOld = () => call('soul_ledger', { action: 'list' })
  const granted = async () => (await ok('soul_ledger', { action: 'list' })).entries.map(row => row.id)
  const page = await knowledge('legacy-list', { limit: 1 })
  const last = await knowledge('legacy-list', { limit: 1, cursor: page.nextCursor })
  assert.equal(page.entries.length, 1)
  assert.equal(last.nextCursor, undefined)
  assert.notEqual(page.entries[0].id, last.entries[0].id)
  const pick = { entryId: page.entries[0].id, scope: 'project' }
  assert.equal((await run({ moduleId: 'alice', action: 'legacy-preview', ...pick, scope: 'general' })).kind, 'error', '旧项目账目不能改为通用授权')
  assert.deepEqual(page.entries[0].scopes, ['project'])
  assert.deepEqual(await granted(), [pick.entryId])
  assert.equal((await ok('soul_ledger', { action: 'list', targetId: last.entries[0].id })).total, 0)
  assert.deepEqual(await owner.withEvidence([{ directory: f.dir, sessionId: agent.session.id }], undefined, () => owner.records(f.dir, agent.session.id)), [])
  assert.ok(!JSON.stringify(await ok('manage_soul', { action: 'status' })).includes(pick.entryId), '状态不输出旧账授权表')
  const globalPick = { entryId: last.entries[0].id, scope: 'general' }
  assert.equal((await run({ moduleId: 'alice', action: 'legacy-preview', ...pick })).kind, 'error')
  const proposed = await knowledge('legacy-preview', globalPick)
  const confirm = { ...globalPick, action: 'legacy-confirm', moduleId: 'alice', expectedRevision: proposed.expectedRevision }
  agent.session = await createLiveSession(ctx, { id: 'child', meta: { origin: 'subagent' } })
  assert.equal((await run({ moduleId: 'alice', action: 'legacy-preview', ...globalPick })).kind, 'error')
  assert.equal((await run(confirm)).kind, 'error')
  agent.session = primary
  assert.equal((await run({ ...confirm, scope: 'project' })).kind, 'error')
  assert.equal((await run({ ...confirm, sessionId: agent.session.id })).kind, 'error')
  assert.equal((await call('manage_soul', confirm)).isError, true)
  writeFileSync(ledgerPath, original.toString().replace('FIRST LEGACY', 'ALTERED ROW'))
  assert.equal((await run(confirm)).kind, 'error')
  writeFileSync(ledgerPath, original)
  agent.session = other
  assert.equal((await listOld()).isError, true, 'ref 不授予通用权限')
  assert.equal((await call('open_reference', { reference: hit.reference })).isError, true, '其他主会话不能打开旧项目引用')
  assert.equal((await run(confirm)).kind, 'error', '不能确认其他主会话的预览')
  await knowledge('legacy-confirm', { ...globalPick, expectedRevision: (await knowledge('legacy-preview', globalPick)).expectedRevision })
  assert.deepEqual(await granted(), [globalPick.entryId])
  agent.session = await createLiveSession(ctx, { id: 'delegated', meta: { delegationDepth: 1 } })
  assert.equal((await listOld()).isError, true, '旧账的读取授权仅适用于主会话')
  agent.session = primary
  assert.deepEqual(await granted(), [pick.entryId, globalPick.entryId])
  assert.equal((await run({ moduleId: 'alice', action: 'legacy-revoke', ...pick, expectedRevision: page.revision })).kind, 'error')
  await knowledge('legacy-revoke', { ...pick, expectedRevision: currentRevision() })
  assert.deepEqual(await granted(), [globalPick.entryId])
  await knowledge('legacy-revoke', { ...globalPick, expectedRevision: currentRevision() })
  assert.equal((await listOld()).isError, true)
  assert.deepEqual(readFileSync(ledgerPath), original, '逐项授权和撤权不能改动原账本')
  assert.equal((await ok('open_reference', { reference: hit.reference })).content, 'CHANGED')
  const oldSource = await select({ sessionId: 'old', seqs: [1] })
  const historyHit = (await ok('search_sources', { query: 'HISTORY ONE' })).hits[0]
  assert.equal(historyHit.reference.kind, 'session')
  const temporary = await select({ sessionId: 'temporary', seqs: [2] })
  renameSync(join(root, 'old.md'), join(root, 'offline.md'))
  try {
    assert.equal((await ok('search_sources', { query: 'HISTORY ONE' })).hits.length, 1, '单份外部资料离线不应阻断其他授权来源')
    assert.equal((await call('open_reference', { reference: hit.reference })).isError, true)
    const version = (await knowledge('status')).revision
    await knowledge('revoke', { sourceId: temporary, expectedRevision: version })
    assert.deepEqual((await ok('search_sources', { query: 'HISTORY TWO' })).hits, [])
  } finally { renameSync(join(root, 'offline.md'), join(root, 'old.md')) }
  assert.equal((await ok('open_reference', { reference: hit.reference })).content, 'CHANGED')
  assert.deepEqual((await ok('search_sources', { query: 'HISTORY TWO' })).hits, [], '未选择历史事件不扫描')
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
  const self = renderSoulSelf(f.dir, agent, undefined, 12288, undefined, [], undefined, false)
  assert.match(self, /USER SKELETON/)
  assert.match(self, /moduleId.*alice/)
  assert.match(self, /待归类/)
  assert.doesNotMatch(self, /OLD LEDGER/)
  assert.equal((await run({ moduleId: 'alice', action: 'revoke', sourceId: selected, expectedRevision: currentRevision() })).kind, 'success')
  assert.equal((await call('open_reference', { reference: hit.reference })).isError, true, '旧引用撤权后立即拒绝')
  assert.deepEqual((await ok('search_sources', { query: 'CHANGED' })).hits, [])
  assert.equal(readFileSync(join(root, 'old.md'), 'utf8'), 'CHANGED')
  const stale = await knowledge('source-preview', { path: 'shared.md', scope: 'general' })
  writeFileSync(join(root, 'shared.md'), 'UPDATED SOURCE')
  assert.equal((await run({ ...previewFile, action: 'source-confirm', expectedRevision: stale.expectedRevision })).kind, 'error')
  const shared = await select({ path: 'shared.md' })
  agent.session = other
  const reference = (await ok('search_sources', { query: 'UPDATED SOURCE' })).hits[0].reference
  assert.equal((await ok('open_reference', { reference })).content, 'UPDATED SOURCE')
  await knowledge('revoke', { sourceId: shared, expectedRevision: currentRevision() })
  assert.equal((await call('open_reference', { reference })).isError, true)
  mkdirSync(join(f.root, 'other'))
  assert.equal(owner.status(join(f.root, 'other')).state, 'unbound')
  assert.equal(readFileSync(join(root, 'old.md'), 'utf8'), 'CHANGED')
  assert.equal(readFileSync(join(root, 'SELF.src.md'), 'utf8'), 'MY SELF')
  assert.equal(readFileSync(join(root, '02-soul.jsonl'), 'utf8'), 'OLD LEDGER')
  renameSync(join(root, 'old.md'), join(root, 'old-original.md'))
  mkdirSync(join(root, 'old.md'))
  assert.equal(owner.status(f.dir).state, 'unavailable', '授权文件变成目录必须停用')
  renameSync(join(root, 'old.md'), join(root, 'old-directory'))
  renameSync(join(root, 'old-original.md'), join(root, 'old.md'))
  renameSync(join(root, 'general'), join(root, 'general-original'))
  writeFileSync(join(root, 'general'), 'NOT DIRECTORY')
  assert.equal(owner.status(f.dir).state, 'unavailable', '写入目录变成文件必须停用')
  renameSync(join(root, 'general'), join(root, 'general-file'))
  renameSync(join(root, 'general-original'), join(root, 'general'))
  mkdirSync(join(root, '.runtime'))
  writeFileSync(join(root, '.runtime', 'snapshot.json'), '{}')
  for (const path of ['.RUNTIME/snapshot.json', 'SELF.src.md']) assert.equal((await run({ ...previewFile, path })).kind, 'error')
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
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/.soul-ledger-v2.json', content: 'x' }, {}))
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

  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/x.jsonl', content: 'a'.repeat(1024 * 1024 + 1) }, {}), /1 MiB/)
  writeFileSync(join(f.dir, 'memory.md'), 'a'.repeat(1024 * 1024))
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'memory.md', content: 'x' }, {}), /1 MiB/, '写侧不制造读不出来的文件')
  writeFileSync(join(f.dir, 'data', 'ledger-big.jsonl'), Buffer.alloc(1024 * 1024 + 1, 0x0a))
  const big = await read.execute({ moduleId: 'alice', path: 'data/ledger-big.jsonl' }, {})
  assert.ok(big.bytes > 1024 * 1024, 'data 读上限与 8 MiB 写上限对齐')
  writeFileSync(join(f.dir, 'data', 'full.jsonl'), Buffer.alloc(8 * 1024 * 1024, 0x0a))
  await assert.rejects(append.execute({ moduleId: 'alice', path: 'data/full.jsonl', content: 'x' }, {}), /8 MiB/)
})
