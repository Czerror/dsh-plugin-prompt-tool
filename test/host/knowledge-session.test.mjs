import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Sessions, { Session } from '@deepseek-ai/dsh-session-store'
import Projections from '@deepseek-ai/dsh-session-projection'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'

async function knowledgeFixture(t) {
  const { openSoulKnowledge } = await import('../../src/host/soul-knowledge.ts')
  const { loadKnowledgeSession } = await import('../../src/runtime/soul-knowledge.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { tempDir } = await import('../fixtures/host-harness.mjs')
  const home = tempDir('pt-history-'), dir = join(home, 'modules', 'alice'), sessions = join(home, 'sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  restoreModuleRules(dir)
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.use(Sessions)
  await root.use(Persistence, { root: sessions, compression: 'none' })
  await root.use(SessionDataPersisted)
  await root.use((await import('@deepseek-ai/dsh-storage')).default)
  await root.use(await import('@deepseek-ai/dsh-storage-json'), { root: join(home, 'storage') })
  await root.use(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' })
  const open = () => openSoulKnowledge(root.storageDomain, (id, signal) => loadKnowledgeSession(root, id, signal))
  const owner = await open()
  const signal = new AbortController().signal
  const { createLiveSession } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const current = await createLiveSession(root, { id: 'current' })
  const { setModuleEnabled } = await import('../../src/host/config-store.ts')
  await owner.manage(dir, { moduleId: 'alice', action: 'enable', expectedRevision: owner.status(dir, current.id).revision }, current.id, signal, () => {
    assert.equal(root.sessions.get(current.id), current)
  }, () => setModuleEnabled(join(home, 'modules'), 'alice', true))
  return { root, owner, open, current, dir, home, sessions, signal }
}

test('时间线跨检索回执连续读取同一事件，命中内容变更后拒绝旧游标', async () => {
  const { createModuleRetrieval } = await import('../../src/host/module-retrieval.ts')
  const message = text => ({ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const text = 'PAGE'.repeat(6400)
  let events = [message(text)]
  const session = { id: 'current', snapshotEvents: () => events }
  const retrieval = createModuleRetrieval(() => ({ moduleId: 'alice', dir: tmpdir(), paths: [], session }))
  const query = { mode: 'timeline', query: 'PAGE', limit: 1 }
  const { hits, nextCursor: cursor } = await retrieval.search(query)
  assert.ok(cursor)
  events = [...events,
    { seq: 1, type: 'tool/call', data: { callId: 'first', name: 'search_sources' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'first', content: [{ type: 'text', text: hits[0].content }] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'next', name: 'search_sources' } },
  ]
  const next = await retrieval.search({ ...query, cursor })
  assert.equal(next.hits[0].reference.start, hits[0].reference.end)
  events = [message(text + '!'), ...events.slice(1)]
  await assert.rejects(retrieval.search({ ...query, cursor }), /游标/)
})

test('已登记的历史会话缺失时只跳过对应引用，保留其他证据并复核', async t => {
  const { root, owner, current, dir, home, sessions, signal } = await knowledgeFixture(t)
  t.after(() => owner.dispose())
  for (const sessionId of ['lost', 'kept']) {
    const data = await root.sessionData.create(sessionId, { cwd: home })
    data.append([{ type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }])
    await data.flush()
    await data.close()
    const selection = { moduleId: 'alice', sessionId, seqs: [0] }
    const { expectedRevision } = await owner.manage(dir, { ...selection, action: 'source-preview' }, current.id, signal)
    await owner.manage(dir, { ...selection, action: 'source-confirm', expectedRevision }, current.id, signal)
    if (sessionId === 'lost') renameSync(sessions, join(home, 'archived'))
  }
  await owner.withEvidence([{ directory: dir, sessionId: 'current' }], signal, async verify => {
    assert.deepEqual(owner.sources(dir, 'current').histories.map(row => row.sessionId), ['kept'])
    await verify()
    renameSync(sessions, join(home, 'moved'))
    await assert.rejects(verify)
  })
  assert.equal(owner.status(dir).binding.histories.length, 2)
  await assert.rejects(owner.withEvidence([{ directory: dir, sessionId: 'lost' }], signal, () => {}))
  renameSync(join(home, 'archived'), sessions)
  const restored = await owner.manage(dir, { moduleId: 'alice', action: 'sources' }, 'current', signal)
  assert.deepEqual(restored.histories.map(row => row.sessionId), ['lost'])
})

test('重开旧绑定移除参与清单，恢复首笔写账并保护正式来源', async t => {
  const { root, owner, open, current, dir } = await knowledgeFixture(t)
  const { definition, conflictDefinition } = await import('../../src/host/soul-binding.ts')
  const { revisionOf } = await import('../../src/host/module-write.ts')
  const { appendSoulLedger } = await import('../../src/host/soul-ledger.ts')
  await owner.dispose()
  const domain = await root.storageDomain.open(definition)
  const table = domain.table('memories')
  const [[key, binding]] = table.entries()
  const sessionId = current.id
  const ids = ['manual', 'unused', 'revoked', 'conflict', 'ledger', 'record', 'root', 'ref', 'learning', 'evidence', 'basis', 'support', 'counter']
  const histories = ids.map((id, seq) => ({ id, sessionId, seqs: [seq], versions: ['v1'], revoked: id === 'revoked', ...(id === 'manual' ? {} : { automatic: true }) }))
  histories.unshift({ id: 'revoked', sessionId, seqs: [ids.indexOf('revoked')], versions: ['v0'], revoked: false, automatic: true })
  const origin = { operation: 'write', sessionId, rootSessionId: sessionId, seq: ids.indexOf('ledger'), time: 1, sourceId: 'ledger', version: 'v2' }
  appendSoulLedger(dir, { type: 'fact', text: '未能补登记' }, { sessionId, origin })
  const first = { ...origin, operation: 'first', seq: ids.length, sourceId: 'first-source' }
  appendSoulLedger(dir, { type: 'fact', text: '待恢复的首笔' }, { sessionId, origin: first })
  const generation = binding.continuity.generation
  await table.put(key, { ...binding, histories,
    participants: [{ sessionId, generation, rootSessionId: sessionId, cursor: 0, boundary: 0, grants: ids, evidenceGrants: ['outside', 'unused', 'root'] }],
    pendingWrite: { generation, proof: revisionOf(JSON.stringify([first.operation, first.sourceId, sessionId, first.seq, first.time, first.version, sessionId, null])) },
    records: [{ ...origin, operation: 'previous', sourceId: 'record', seq: ids.indexOf('record'), version: 'v1', entryId: 'entry', pending: false }],
    publications: [{ id: 'publication', path: 'published.md', version: 'v1', roots: ['root'], rootVersions: ['v1'], refs: ['ref'] }],
    learning: [{ id: 'learn', text: '旧学习', layer: 'expression', state: 'withdrawn', sourceId: 'learning', sourceVersion: 'v1',
      evidence: [{ id: 'evidence', version: 'v1' }], roots: ['basis'], refs: ['support'],
      assessment: { decision: 'candidate', reason: '待核实', unresolved: true, counterRefs: ['counter'] } }],
  })
  await domain.close()
  const conflicts = await root.storageDomain.open(conflictDefinition)
  await conflicts.table('conflicts').put(revisionOf(JSON.stringify(histories.find(row => row.id === 'conflict'))), true)
  await conflicts.close()

  const reopened = await open()
  const saved = reopened.status(dir).binding
  await reopened.dispose()
  assert.deepEqual(saved.histories, [...histories.filter(row => row.id !== 'unused'),
    { id: first.sourceId, sessionId, seqs: [first.seq], versions: [first.version], revoked: false, automatic: true }])
  assert.deepEqual(saved.records.map(row => row.operation), ['previous', 'first'])
  assert.equal(saved.pendingWrite, undefined)
  assert.equal(saved.participants, undefined)
  const again = await open()
  t.after(() => again.dispose())
  assert.deepEqual(again.status(dir).binding, saved)
})

test('首次委派观察排队时的新用户消息不改变委派出处', async t => {
  const { root, owner, current, dir } = await knowledgeFixture(t)
  t.after(() => owner.dispose())
  const { createLiveSession } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const input = text => current.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const initial = input('dispatch')
  const child = await createLiveSession(root, { id: 'child', meta: { origin: 'subagent', parentSession: current.id, delegationDepth: 1 } })
  const admitted = owner.observe(dir, child.id, child.seq, current)
  input('later')
  await admitted
  assert.equal(owner.participant(dir, child.id).rootMessageId, initial.data.id)
})

test('启动时目录离线，恢复后的新会话首笔写账不依赖旧参与清单', async t => {
  const { root, owner, open, current, dir, signal } = await knowledgeFixture(t)
  const { definition } = await import('../../src/host/soul-binding.ts')
  const { appendSoulLedger } = await import('../../src/host/soul-ledger.ts')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  await owner.dispose()
  const domain = await root.storageDomain.open(definition), table = domain.table('memories')
  const [[key, binding]] = table.entries()
  await table.put(key, { ...binding, participants: [{ sessionId: 'old', generation: binding.continuity.generation,
    rootSessionId: 'old', cursor: 0, boundary: 0, grants: [] }] })
  await domain.close()
  let reopened
  renameSync(dir, dir + '.offline')
  try { reopened = await open() } finally { renameSync(dir + '.offline', dir) }
  t.after(() => reopened.dispose())
  const event = current.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'current' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  await reopened.observe(dir, current.id, event.seq)
  const result = await reopened.record(dir, current.id, 'new', origin => appendSoulLedger(dir,
    { type: 'fact', text: '恢复后写账' }, { sessionId: current.id, signal, origin }), signal)
  assert.equal(result.derived.state, 'pending')
  assert.equal(result.reference.seq, event.seq)
  assert.equal(reopened.status(dir).binding.participants, undefined)
})

test('loadKnowledgeSession 使用 PersistedSessionDataService mode:read 分页读取离线会话并拒绝超预算会话', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'pt-offline-knowledge-'))
  const { loadKnowledgeSession } = await import('../../src/runtime/soul-knowledge.ts')
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const bare = new Context()
  t.after(() => bare.fiber.dispose())
  await assert.rejects(() => loadKnowledgeSession(bare, 'missing'), /历史会话持久服务不可用/)

  const root = new Context()
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(SessionDataPersisted)
  await root.use(Projections)
  t.after(() => root.fiber.dispose())

  const writeOffline = async (id, buildEvents) => {
    const data = await root.sessionData.create(id, { cwd: home })
    data.append(buildEvents())
    await data.flush()
    await data.close()
    assert.equal(root.sessions.get(id), undefined)
  }

  const now = Date.now()
  await writeOffline('offline-paged', () => {
    const events = [{ type: 'turn/start', seq: 0, time: now, data: { turn: 1 } }]
    for (let step = 1; step <= 1024; step++) {
      events.push({ type: 'step/start', seq: events.length, time: now + events.length, data: { turn: 1, step } })
      events.push({ type: 'step/end', seq: events.length, time: now + events.length, data: { turn: 1, step } })
    }
    events.push({ type: 'turn/end', seq: events.length, time: now + events.length, data: { turn: 1, reason: { kind: 'completed' } } })
    return events
  })
  const loaded = await loadKnowledgeSession(root, 'offline-paged')
  const loadedEvents = loaded.snapshotEvents()
  assert.equal(loaded.id, 'offline-paged')
  assert.equal(loadedEvents.length, 2050)
  assert.equal(loadedEvents[0].seq, 0)
  assert.equal(loadedEvents.at(-1).seq, 2049)

  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await assert.rejects(() => loadKnowledgeSession(root, 'offline-paged', aborted.signal), /cancelled/)

  const bytesData = await root.sessionData.create('offline-over-bytes', { cwd: home })
  const bytesSession = Session.fromData(bytesData, { mode: 'create' })
  bytesSession.append('turn/start', { turn: 1 })
  const chunk = 'x'.repeat(1024 * 1024)
  for (let i = 1; i <= 34; i++) {
    bytesSession.append('user/message', {
      id: `u-${i}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: chunk }],
    }, { surfaceOp: 'append' })
  }
  bytesSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await bytesData.flush()
  await bytesData.close()
  assert.equal(root.sessions.get('offline-over-bytes'), undefined)
  await assert.rejects(() => loadKnowledgeSession(root, 'offline-over-bytes'), /授权会话超出检索预算/)
  const selected = await loadKnowledgeSession(root, 'offline-over-bytes', undefined, new Set([34, 1, 2]))
  assert.deepEqual(selected.snapshotEvents().map(event => [event.seq, event.data.id, event.data.content[0].text.length]), [
    [1, 'u-1', chunk.length], [2, 'u-2', chunk.length], [34, 'u-34', chunk.length],
  ])
  await assert.rejects(() => loadKnowledgeSession(root, 'offline-over-bytes', undefined,
    new Set(Array.from({ length: 34 }, (_, index) => index + 1))), /授权会话超出检索预算/)
  assert.deepEqual((await loadKnowledgeSession(bare, 'missing', undefined, new Set())).snapshotEvents(), [])
  for (const seq of [0, 2050]) {
    await assert.rejects(() => loadKnowledgeSession(root, 'offline-paged', undefined, new Set([seq])), /授权原始事件/)
  }

  await writeOffline('offline-over-count', () => {
    const events = [{ type: 'turn/start', seq: 0, time: now, data: { turn: 1 } }]
    for (let step = 1; step <= 50000; step++) {
      events.push({ type: 'step/start', seq: events.length, time: now + events.length, data: { turn: 1, step } })
      events.push({ type: 'step/end', seq: events.length, time: now + events.length, data: { turn: 1, step } })
    }
    events.push({ type: 'turn/end', seq: events.length, time: now + events.length, data: { turn: 1, reason: { kind: 'completed' } } })
    return events
  })
  await assert.rejects(() => loadKnowledgeSession(root, 'offline-over-count'), /授权会话超出检索预算/)
})
