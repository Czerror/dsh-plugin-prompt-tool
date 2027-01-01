import test from 'node:test'
import assert from 'node:assert/strict'
import { createInstructionEditor } from '../../src/client/data/instruction-editor.ts'
import { PROMPT_TOOL_DICTS } from '../../src/client/locales.ts'

const context = (contextId) => ({ contextId, cwd: '/work', source: 'session' })

const file = (fileId, text, revision = `rev-${fileId}`) => ({
  fileId,
  path: `/work/${fileId}`,
  displayPath: fileId,
  scope: 'project',
  status: 'ready',
  text,
  revision,
})

const instructionsSnapshot = (contextId, files) => ({ context: context(contextId), files })

const policyOk = (revision) => ({ ok: true, value: { policy: { files: {} }, revision, exists: true } })

function makeEditor(responses = {}) {
  const calls = []
  const notices = []
  let session = 'session-a'
  const editor = createInstructionEditor({
    t: key => PROMPT_TOOL_DICTS.en[key],
    request: async (_t, endpoint, body) => {
      calls.push({ endpoint, body })
      const handler = responses[endpoint]
      if (handler === undefined) return { ok: false, message: `unexpected ${endpoint}` }
      return typeof handler === 'function' ? handler(body) : handler
    },
    sessionId: () => session,
    notify: (kind, key, params) => { notices.push({ kind, key, params }) },
    onChange: () => {},
  })
  return { editor, calls, notices, setSession: (next) => { session = next } }
}

function ready(responses) {
  const harness = makeEditor(responses)
  harness.editor.switchSession('session-a')
  harness.editor.ingestSnapshot({
    instructions: instructionsSnapshot('ctx-a', [file('a', 'A'), file('b', 'B')]),
    policyResult: policyOk('policy-1'),
    expectPolicy: harness.editor.getPolicy(),
  })
  harness.editor.patchText('a', 'A1')
  harness.editor.patchText('b', 'B1')
  return harness
}

test('逐文件结果：一个成功一个冲突，成功文件立即确认基线，失败草稿保留并报出原因', async () => {
  let disk = { ...file('b', '', null), status: 'unreadable', message: '无法读取' }
  const harness = ready({
    instructions: () => ({ ok: true, value: { instructions: instructionsSnapshot('ctx-a', [file('a', 'A1', 'rev-a2'), disk]) } }),
    agentsFile: (body) => body.fileId === 'a'
      ? { ok: true, value: { fileId: 'a', revision: 'rev-a2' } }
      : { ok: false, code: 'agents-file-conflict', message: '文件已在磁盘上变化' },
  })

  assert.equal(await harness.editor.saveFiles(), false)

  const drafts = harness.editor.getPool().drafts
  assert.equal(drafts.find((draft) => draft.fileId === 'a').revision, 'rev-a2', '成功文件立即确认新版本')
  assert.equal(drafts.find((draft) => draft.fileId === 'a').savedContent, 'A1')
  assert.equal(drafts.find((draft) => draft.fileId === 'b').content, 'B1', '失败草稿保留用户正文')
  assert.equal(drafts.find((draft) => draft.fileId === 'b').conflict, true, '冲突标记可供卡片提示')
  assert.equal(harness.notices.length, 1, '整批只报一次')
  assert.equal(harness.notices[0].kind, 'error')
  const { key, params } = harness.notices[0]
  assert.equal(params.count, 1, '报出失败数')
  assert.equal(params.total, 2, '报出总数')
  assert.match(params.details, /文件已在磁盘上变化/, '逐文件原因不被吞掉')
  for (const dict of Object.values(PROMPT_TOOL_DICTS)) {
    for (const name of Object.keys(params)) assert.ok(dict[key].includes(`{${name}}`))
  }

  await harness.editor.reloadFile('b')
  assert.equal(harness.editor.getPool().drafts.find(draft => draft.fileId === 'b').content, 'B1')
  assert.equal(harness.notices.at(-1).kind, 'error')
  disk = file('b', 'B2', 'rev-b2')
  await harness.editor.reloadFile('b')
  assert.equal(harness.editor.getPool().drafts.find(draft => draft.fileId === 'b').content, 'B2')
  assert.equal(harness.notices.at(-1).kind, 'ok')
})

test('在途会话变化：不再发第二个请求，迟到响应不写回草稿', async () => {
  const first = Promise.withResolvers()
  const harness = ready({ agentsFile: () => first.promise })
  const saving = harness.editor.saveFiles()
  harness.editor.patchText('a', 'A2')
  const closing = harness.editor.saveFiles(['a'])
  harness.setSession('session-b')
  first.resolve({ ok: true, value: { fileId: 'a', revision: 'rev-a2' } })

  assert.deepEqual(await Promise.all([saving, closing]), [false, false])

  assert.equal(harness.calls.filter((call) => call.endpoint === 'agentsFile').length, 1, '切换后不继续提交批次')
  assert.equal(harness.editor.getPool().drafts.find((draft) => draft.fileId === 'a').revision, 'rev-a', '迟到成功不写入')
  assert.equal(harness.editor.getPool().drafts.find((draft) => draft.fileId === 'b').saving, true, '未发出的请求不会被误清忙碌态')
})

test('关闭编辑栏后只续写选中文件在途期间的新正文，采用确认后的文件版本', async () => {
  const first = Promise.withResolvers()
  const harness = ready({
    agentsFile: body => body.expectedRevision === 'rev-a' ? first.promise : { ok: true, value: { fileId: 'a', revision: 'rev-a3' } },
  })
  const saving = harness.editor.saveFiles(['a'])
  const unchangedBlur = harness.editor.saveFiles(['a'])
  harness.editor.patchText('a', 'A2')
  const closing = harness.editor.saveFiles(['a'])
  const blur = harness.editor.saveFiles(['a'])
  assert.equal(harness.calls.length, 1)
  first.resolve({ ok: true, value: { fileId: 'a', revision: 'rev-a2' } })
  assert.deepEqual(await Promise.all([saving, closing, blur, unchangedBlur]), [true, true, true, true])
  assert.deepEqual(harness.calls.map(({ body }) => [body.fileId, body.expectedRevision, body.content]), [
    ['a', 'rev-a', 'A1'], ['a', 'rev-a2', 'A2'],
  ])
  assert.equal(harness.editor.getPool().drafts.find(draft => draft.fileId === 'b').savedContent, 'B')
})

test('策略乐观并发：409 不更新快照，下一次请求仍带读取时的 revision', async () => {
  let attempt = 0
  const harness = makeEditor({
    instructionsPolicy: () => {
      attempt += 1
      return attempt === 1
        ? { ok: false, code: 'instructions-policy-conflict', message: '策略已变化' }
        : { ok: true, value: { policy: { files: { a: { enabled: false } } }, revision: 'policy-2', exists: true } }
    },
  })
  harness.editor.switchSession('session-a')
  harness.editor.ingestSnapshot({
    instructions: instructionsSnapshot('ctx-a', [file('a', 'A')]),
    policyResult: policyOk('policy-1'),
    expectPolicy: harness.editor.getPolicy(),
  })

  assert.equal(await harness.editor.updatePolicy('a', { enabled: false }), false)
  assert.equal(harness.editor.getPolicy().revision, 'policy-1', '失败不改本地版本')

  const requests = () => harness.calls.filter((call) => call.endpoint === 'instructionsPolicy')
  assert.equal(requests().at(-1).body.expectedRevision, 'policy-1', '重试仍用读取时版本')

  harness.calls.length = 0
  assert.equal(await harness.editor.updatePolicy('a', { enabled: false }), true)
  assert.equal(requests()[0].body.expectedRevision, 'policy-1')
  assert.equal(harness.editor.getPolicy().revision, 'policy-2', '成功后才更新版本')
  assert.equal(harness.editor.projectCards()[0]?.enabled, false)
})

test('策略写入期间重读同一版本仍确认回执，重读新版本则保留新快照', async () => {
  for (const revision of ['policy-1', 'policy-3']) {
    const { editor } = ready({
      instructionsPolicy: () => {
        editor.ingestSnapshot({ expectPolicy: editor.getPolicy(), policyResult: policyOk(revision) })
        return policyOk('policy-2')
      },
    })
    assert.equal(await editor.updatePolicy('a', { enabled: false }), revision === 'policy-1')
    assert.equal(editor.getPolicy().revision, revision === 'policy-1' ? 'policy-2' : revision)
  }
})
