import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Sessions from '@deepseek-ai/dsh-session-store'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'

async function knowledgeFixture(t) {
  const { openMemoryKnowledge } = await import('../../src/host/memory-knowledge.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { tempDir } = await import('../fixtures/host-harness.mjs')
  const home = tempDir('pt-knowledge-'), dir = join(home, 'modules', 'alice')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  restoreModuleRules(dir)
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.use(Sessions)
  await root.use(SessionDataPersisted)
  await root.use((await import('@deepseek-ai/dsh-storage')).default)
  await root.use(await import('@deepseek-ai/dsh-storage-json'), { root: join(home, 'storage') })
  await root.use(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' })
  const open = () => openMemoryKnowledge(root.storageDomain)
  const owner = await open()
  const signal = new AbortController().signal
  const { createLiveSession } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const current = await createLiveSession(root, { id: 'current' })
  return { root, owner, open, current, dir, signal }
}

test('时间线跨检索回执连续读取同一事件，命中内容变更后拒绝旧游标', async () => {
  const { createModuleRetrieval } = await import('../../src/host/module-retrieval.ts')
  const message = text => ({ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const text = 'PAGE'.repeat(6400)
  let events = [message(text)]
  const session = { id: 'current', snapshotEvents: () => events }
  const retrieval = createModuleRetrieval(() => ({ moduleId: 'alice', dir: tmpdir(), paths: [], session }))
  const { makeSessionReference } = await import('../../src/engine/retrieval-reference.ts')
  const reference = makeSessionReference('alice', session.id, events, [0])
  const first = await retrieval.open({ ...reference, end: undefined })
  assert.equal(first.content.length, reference.end)
  assert.equal(first.nextReference.start, reference.end)
  assert.equal((await retrieval.open(first.nextReference)).content, JSON.stringify(events[0]).slice(reference.end, first.nextReference.end))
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

test('首次写账无需登记，原文缺失仍可整理与学习，暂停跨重启生效', async t => {
  const { owner, open, current, dir, signal } = await knowledgeFixture(t)
  const { appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  const commit = origin => appendMemoryLedger(dir, { type: 'note', text: '事实' }, { sessionId: current.id, origin })
  let changes = 0
  const unsubscribe = owner.onChange(() => { changes++ })
  const { reference } = await owner.record(dir, current.id, 'first', commit, signal)
  const revision = owner.status(dir).revision
  const replay = await owner.record(dir, current.id, 'first', commit, signal)
  unsubscribe()
  assert.equal(replay.appended, false)
  assert.equal(replay.reference.entryId, reference.entryId)
  assert.equal(owner.status(dir).revision, revision)
  assert.equal(changes, 1)
  assert.equal(owner.records(dir)[0].entryId, reference.entryId)
  const result = await owner.consolidate(dir, 'other', { expectedRevision: revision, text: '摘要', refs: [reference.entryId] }, signal)
  assert.equal(result.processed, 1)
  assert.equal(owner.pendingCount(dir), 0)
  await owner.learn(dir, {
    layer: '自定义', text: '学习', assessment: { decision: 'adopt' }, ref: reference.entryId, expectedRevision: owner.status(dir).revision,
  }, signal)
  await owner.manage(dir, { moduleId: 'alice', action: 'disable', expectedRevision: owner.status(dir).revision }, '', signal)
  await owner.dispose()
  const reopened = await open()
  t.after(() => reopened.dispose())
  await assert.rejects(reopened.record(dir, current.id, 'second', commit, signal))
  assert.equal(reopened.publications(dir)[0].content, '摘要')
  assert.equal(reopened.learning(dir)[0].text, '学习')
})

test('候选确认复核前项，替换依据失效后可重新纠正', async t => {
  const { owner, current, dir, signal } = await knowledgeFixture(t)
  t.after(() => owner.dispose())
  const { appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  const record = async (text, targetId) => (await owner.record(dir, current.id, text, origin =>
    appendMemoryLedger(dir, { type: 'fact', text, targetId, invalidate: !!targetId }, { sessionId: current.id, origin }), signal)).reference.entryId
  const first = await record('原依据'), second = await record('替换依据')
  const learn = (text, ref, previous, decision = 'adopt') => owner.learn(dir, {
    layer: '自定义', text, ref, previous, assessment: { decision }, expectedRevision: owner.status(dir).revision,
  }, signal)
  const original = await learn('原项', first)
  const candidate = await learn('候选', first, original.id, 'candidate')
  const replacement = await learn('替换', second, original.id)
  const confirm = () => owner.manage(dir, { moduleId: 'alice', action: 'learning-confirm', learningId: candidate.id,
    expectedRevision: owner.status(dir).revision }, current.id, signal)
  const active = () => owner.learning(dir).map(item => item.id)
  await assert.rejects(confirm)
  assert.deepEqual(active(), [replacement.id])
  await record('依据失效', second)
  assert.deepEqual(active(), [original.id])
  await confirm()
  assert.deepEqual(active(), [candidate.id])
})

test('复制账本后能独立读取记录，不继承原模块暂停状态', async t => {
  const { owner, current, dir, signal } = await knowledgeFixture(t)
  t.after(() => owner.dispose())
  const { appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  await owner.record(dir, current.id, 'note', origin => appendMemoryLedger(dir,
    { type: 'note', text: '待办', pending: true }, { sessionId: current.id, origin }), signal)
  await owner.manage(dir, { moduleId: 'alice', action: 'disable', expectedRevision: owner.status(dir).revision }, '', signal)
  const copy = dir + '-copy'
  cpSync(dir, copy, { recursive: true })
  assert.equal(owner.continuityEnabled(copy), true)
  assert.deepEqual(owner.recall(copy, 'alice-copy', { action: 'resume' }).entries.map(item => item.text), ['待办'])
})

test('排队时的新用户消息不改变委派写账的出处', async t => {
  const { root, owner, current, dir, signal } = await knowledgeFixture(t)
  t.after(() => owner.dispose())
  const { appendMemoryLedger } = await import('../../src/host/memory-ledger.ts')
  const { createLiveSession } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const input = text => current.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const initial = input('dispatch')
  const child = await createLiveSession(root, { id: 'child', meta: { origin: 'subagent', parentSession: current.id, delegationDepth: 1 } })
  const record = owner.record(dir, child.id, 'child', origin => appendMemoryLedger(dir,
    { type: 'fact', text: '委派' }, { sessionId: child.id, origin }), signal, { session: child, root: current })
  input('later')
  assert.equal((await record).reference.rootMessageId, initial.data.id)
})

test('原文按序号读取活跃和离线会话的同一条事件，来源缺失不回退', { timeout: 20000 }, async t => {
  const { readEvidenceEvent } = await import('../../src/runtime/memory-knowledge.ts')
  const { tempDir } = await import('../fixtures/host-harness.mjs')
  const home = tempDir('pt-evidence-')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await assert.rejects(readEvidenceEvent(root, 'missing', 0), /持久服务不可用/)
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(SessionDataPersisted)
  assert.equal(await readEvidenceEvent(root, 'missing', 0), undefined)

  const id = 'large'
  const data = await root.sessionData.create(id, { cwd: home })
  const session = root.sessions.prepare(data, { mode: 'create' })
  const detach = root.sessions.enter(session)
  root.sessions.announce(session)
  const chunk = 'x'.repeat(1024 * 1024)
  for (let i = 0; i < 34; i++) {
    session.append('user/message', {
      id: `u-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: chunk }],
    }, { surfaceOp: 'append' })
  }
  const live = await readEvidenceEvent(root, id, 32)
  assert.equal(live.data.id, 'u-32')
  assert.equal(await readEvidenceEvent(root, id, 34), undefined)
  await data.close()
  detach()
  assert.equal(root.sessions.get(id), undefined)

  const open = root.sessionPersistence.open.bind(root.sessionPersistence)
  const reads = []
  t.mock.method(root.sessionPersistence, 'open', async (...args) => {
    const handle = await open(...args)
    const read = handle.read.bind(handle)
    t.mock.method(handle, 'read', (...range) => {
      reads.push(range.slice(0, 2))
      return read(...range)
    })
    return handle
  })
  await assert.rejects(readEvidenceEvent(root, id, 32, AbortSignal.abort(new Error('cancelled'))), /cancelled/)
  assert.deepEqual(await readEvidenceEvent(root, id, 32), live)
  assert.deepEqual(reads, [[32, 1]])
})
