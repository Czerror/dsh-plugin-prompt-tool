import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuery from '@deepseek-ai/dsh-session-query'
import { fakeReq, fakeRes, handlerTable, idlePublication } from '../fixtures/host-harness.mjs'
import { createInstructionEditor } from '../../src/client/data/instruction-editor.ts'

const home = mkdtempSync(join(tmpdir(), 'pt-guard-home-'))
process.env.DSH_HOME = home
const { BRIDGE_ENDPOINTS, SETTINGS_BRIDGE_PREFIX } = await import('../../src/shared/bridge-contract.ts')
const { createBridgeRuntime } = await import('../../src/runtime/bridge-runtime.ts')
const { mountSettingsRoutes } = await import('../../src/runtime/settings-bridge.ts')
const { userModulesDir } = await import('../../src/host/module-dirs.ts')
mkdirSync(userModulesDir(), { recursive: true })

const rootA = mkdtempSync(join(tmpdir(), 'pt-guard-a-'))
const rootB = mkdtempSync(join(tmpdir(), 'pt-guard-b-'))
const outside = mkdtempSync(join(tmpdir(), 'pt-guard-outside-'))
mkdirSync(join(rootA, '.git'), { recursive: true })
mkdirSync(join(rootB, '.git'), { recursive: true })
writeFileSync(join(home, 'AGENTS.md'), 'GLOBAL RULES\n', 'utf8')
writeFileSync(join(rootA, 'AGENTS.md'), 'WORKSPACE A\n', 'utf8')
writeFileSync(join(rootB, 'CLAUDE.md'), 'WORKSPACE B\n', 'utf8')
writeFileSync(join(outside, 'SECRET.md'), 'OUTSIDE SECRET\n', 'utf8')

const root = new Context()
after(async () => {
  await root.fiber.dispose()
  for (const dir of [home, rootA, rootB, outside]) rmSync(dir, { recursive: true, force: true })
})
await mountAgentLoopTestDependencies(root, { workingDirectory: true })
await root.use(Persistence, { root: join(home, 'sessions') })
await root.use(AgentLoop)
await root.use(SessionQuery)
const { handlers, register } = handlerTable()
root.provide('webServer', { register })
root.effect(() => mountSettingsRoutes(root, createBridgeRuntime(idlePublication)))

async function call(endpoint, body, overrides) {
  const handler = handlers.get(SETTINGS_BRIDGE_PREFIX + endpoint)
  assert.ok(handler)
  const res = fakeRes()
  await handler(fakeReq({ body, ...overrides }), res)
  return { status: res.status, body: JSON.parse(res.body) }
}

const create = (sessionId, cwd) => root.agents.create({ sessionId, meta: { cwd } })

test('指令文件端点与非预设写端点同防护：非 loopback 403、非 POST 405（T13）', async () => {
  for (const endpoint of [BRIDGE_ENDPOINTS.agentsFile, BRIDGE_ENDPOINTS.instructionsPolicy]) {
    const remote = await call(endpoint, { fileId: 'x' }, { remoteAddress: '10.0.0.9' })
    assert.equal(remote.status, 403, `${endpoint} 拒绝非 loopback`)
    const method = await call(endpoint, undefined, { method: 'GET' })
    assert.equal(method.status, 405, `${endpoint} 拒绝非 POST`)
  }
})

test('启用一个指令文件不得连带启用共享 YAML 引用的其他文件', async t => {
  const { instructionPolicyPath } = await import('../../src/host/instructions-policy.ts')
  const file = instructionPolicyPath()
  const source = 'files: { a: &shared { name: Demo, enabled: false }, b: *shared }'
  writeFileSync(file, source)
  t.after(() => rmSync(file, { force: true }))
  const { body } = await call(BRIDGE_ENDPOINTS.instructionsPolicy, {})
  const result = await call(BRIDGE_ENDPOINTS.instructionsPolicy, {
    policy: { files: { a: { enabled: true } } }, expectedRevision: body.value.revision,
  })
  assert.equal(result.status, 400)
  assert.equal(result.body.code, 'instructions-policy-invalid')
  assert.equal(readFileSync(file, 'utf8'), source)
})

test('目录候选与越界符号链接都不进入白名单，也不能被写（T13）', async () => {
  const dirWorkspace = mkdtempSync(join(tmpdir(), 'pt-guard-dir-'))
  mkdirSync(join(dirWorkspace, '.git'), { recursive: true })
  mkdirSync(join(dirWorkspace, 'AGENTS.md'), { recursive: true })
  let linked = false
  try {
    symlinkSync(join(outside, 'SECRET.md'), join(dirWorkspace, 'CLAUDE.md'), 'file')
    linked = true
  } catch {
    linked = false
  }
  try {
    await create('session-dir', dirWorkspace)
    const boot = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'session-dir' })
    assert.equal(boot.status, 200)
    const files = boot.body.value.instructions.files
    assert.deepEqual(files.map((file) => file.scope), ['global'], '两个候选都不是可写普通文件')
    const editor = createInstructionEditor({ t: key => key, onChange() {} })
    editor.ingestSnapshot({ instructions: boot.body.value.instructions, expectPolicy: editor.getPolicy(), policyResult: { ok: true, value: editor.getPolicy() } })
    assert.deepEqual(editor.projectCards().map(card => card.params.scope), ['global'], '目录与越界链接都不生成文件卡')

    const write = await call(BRIDGE_ENDPOINTS.agentsFile, {
      sessionId: 'session-dir',
      contextId: boot.body.value.instructions.contextId,
      fileId: 'ffffffffffffffff',
      expectedRevision: null,
      content: 'PWNED\n',
    })
    assert.equal(write.status, 400, '未知 fileId 一律拒绝')
    assert.equal(readFileSync(join(outside, 'SECRET.md'), 'utf8'), 'OUTSIDE SECRET\n', '工作区外文件字节不变')
    if (linked) {
      const linkText = readFileSync(join(dirWorkspace, 'CLAUDE.md'), 'utf8')
      assert.equal(linkText, 'OUTSIDE SECRET\n', '越界链接目标未被写过')
    }
  } finally {
    rmSync(dirWorkspace, { recursive: true, force: true })
  }
})

test('同一会话切换工作区后拒绝旧指令草稿，重读使用当前目录', async () => {
  const { agent } = await create('moving', rootA)
  const { instructions } = (await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'moving' })).body.value
  const file = instructions.files.find(item => item.scope === 'project')
  await root.workingDirectory.set(agent, rootB)
  const write = await call(BRIDGE_ENDPOINTS.agentsFile, {
    sessionId: 'moving', contextId: instructions.contextId,
    fileId: file.fileId, expectedRevision: file.revision, content: 'STALE DRAFT\n',
  })
  assert.equal(write.status, 409)
  assert.equal(write.body.code, 'agents-file-context-stale')
  assert.equal(readFileSync(join(rootA, 'AGENTS.md'), 'utf8'), 'WORKSPACE A\n')
  const fresh = await call(BRIDGE_ENDPOINTS.instructions, { sessionId: 'moving' })
  assert.deepEqual(fresh.body.value.instructions.files.map(item => item.text), ['GLOBAL RULES\n', 'WORKSPACE B\n'])
})

test('存活与冷态本地会话各自解析工作区：文件集不串，旧上下文写请求 409（T11/T12）', async t => {
  await create('session-a', rootA)
  const handle = await create('session-b', rootA)
  await root.workingDirectory.set(handle.agent, rootB)
  await handle.dispose()
  const a = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'session-a' })
  const b = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'session-b' })
  assert.notEqual(a.body.value.instructions.contextId, b.body.value.instructions.contextId)
  assert.deepEqual(
    a.body.value.instructions.files.map((file) => file.text),
    ['GLOBAL RULES\n', 'WORKSPACE A\n'],
    'A 会话只看到全局文件与自己的工作区文件',
  )
  assert.deepEqual(
    b.body.value.instructions.files.map((file) => file.text),
    ['GLOBAL RULES\n', 'WORKSPACE B\n'],
    'B 会话只看到全局文件与自己工作区的文件',
  )

  const aFile = a.body.value.instructions.files.find((file) => file.scope === 'project')
  const crossWrite = await call(BRIDGE_ENDPOINTS.agentsFile, {
    sessionId: 'session-b',
    contextId: a.body.value.instructions.contextId,
    fileId: aFile.fileId,
    expectedRevision: aFile.revision,
    content: 'CROSS WRITE\n',
  })
  assert.equal(crossWrite.status, 409)
  assert.equal(crossWrite.body.code, 'agents-file-context-stale')
  assert.equal(readFileSync(join(rootB, 'CLAUDE.md'), 'utf8'), 'WORKSPACE B\n', 'B 的文件未被改动')
  assert.equal(readFileSync(join(rootA, 'AGENTS.md'), 'utf8'), 'WORKSPACE A\n', 'A 的文件未被改动')

  const bFile = b.body.value.instructions.files.find((file) => file.scope === 'project')
  const write = await call(BRIDGE_ENDPOINTS.agentsFile, {
    sessionId: 'session-b', contextId: b.body.value.instructions.contextId,
    fileId: bFile.fileId, expectedRevision: bFile.revision, content: 'WORKSPACE B UPDATED\n',
  })
  assert.equal(write.status, 200, '冷态会话只允许写入其已探测的工作区文件')
  assert.equal(readFileSync(join(rootB, 'CLAUDE.md'), 'utf8'), 'WORKSPACE B UPDATED\n')

  t.mock.method(root.sessionPersistence, 'stat', async () => { throw new Error('session metadata unreadable') })
  const rejected = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'session-b' })
  assert.equal(rejected.status, 500, '元数据读取失败应拒绝，不能把部署目录冒充该会话工作区')
})

async function checkLocalInstructionsRevoked(handle, invalidate) {
  const sessionId = handle.agent.id
  const { instructions } = (await call(BRIDGE_ENDPOINTS.instructions, { sessionId })).body.value
  const file = instructions.files.find(item => item.scope === 'project')
  assert.equal(file.text, 'WORKSPACE A\n')
  await invalidate()
  for (const cold of [false, true]) {
    if (cold) {
      await handle.dispose()
      assert.ok(await root.sessionPersistence.stat(sessionId), '冷态仍有持久化的会话')
    }
    const write = await call(BRIDGE_ENDPOINTS.agentsFile, {
      sessionId, contextId: instructions.contextId, fileId: file.fileId, expectedRevision: file.revision, content: 'STALE\n',
    })
    assert.equal(write.status, 409)
    assert.equal(write.body.code, 'agents-file-context-stale')
    const fresh = await call(BRIDGE_ENDPOINTS.instructions, { sessionId })
    assert.deepEqual(fresh.body.value.instructions.files.map(item => item.scope), ['global'])
  }
  assert.equal(readFileSync(join(rootA, 'AGENTS.md'), 'utf8'), 'WORKSPACE A\n')
}

test('同一会话切换执行主机后，活跃与冷态均拒写旧的本地指令', async () => {
  const handle = await create('moving-host', rootA)
  await checkLocalInstructionsRevoked(handle, () => root.workingDirectory.setHost(handle.agent, { id: 'fixture', cwd: '/fixture/remote' }))
})

test('项目子目录失效后，活跃与冷态均不再继承上级指令', async () => {
  const sub = mkdtempSync(join(rootA, 'gone-'))
  const handle = await create('missing-cwd', rootA)
  await root.workingDirectory.set(handle.agent, sub)
  await checkLocalInstructionsRevoked(handle, () => rmdirSync(sub))
})

test('无会话或会话已失效时只列全局指令，拒绝写入部署目录', async t => {
  const original = process.cwd()
  process.chdir(rootA)
  t.after(() => process.chdir(original))
  const handle = await create('session-gone', rootB)
  await root.workingDirectory.set(handle.agent, rootA)
  const current = await call(BRIDGE_ENDPOINTS.instructions, { sessionId: 'session-gone' })
  const file = current.body.value.instructions.files.find(item => item.scope === 'project')
  await handle.dispose()
  await using deletion = await root.sessionPersistence.reserveDeletion('session-gone')
  await deletion.delete()
  for (const sessionId of [undefined, 'session-gone']) {
    const read = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId })
    const { contextId, files } = read.body.value.instructions
    assert.deepEqual(files.map(item => item.scope), ['global'])
    const write = await call(BRIDGE_ENDPOINTS.agentsFile, {
      sessionId, contextId, fileId: file.fileId, expectedRevision: file.revision, content: 'STALE\n',
    })
    assert.equal(write.status, 400)
  }
  assert.equal(readFileSync(join(rootA, 'AGENTS.md'), 'utf8'), 'WORKSPACE A\n')
})

test('写暂存期间目标被外部改写：rename 前复核拒绝，外部内容不被覆盖（T10）', async (t) => {
  const rootR = mkdtempSync(join(tmpdir(), 'pt-guard-recheck-'))
  mkdirSync(join(rootR, '.git'), { recursive: true })
  const target = join(rootR, 'AGENTS.md')
  writeFileSync(target, 'ORIGINAL\n', 'utf8')
  try {
    await create('session-r', rootR)
    const boot = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'session-r' })
    const file = boot.body.value.instructions.files.find((item) => item.scope === 'project')
    assert.ok(file, '工作区文件卡在场')
    const real = fs.writeFileSync.bind(fs)
    t.mock.method(fs, 'writeFileSync', (path, ...rest) => {
      real(path, ...rest)
      if (typeof path === 'string' && path.includes('.AGENTS.md.tmp-')) real(target, 'EXTERNAL WRITE\n')
    })
    syncBuiltinESMExports()
    const write = await call(BRIDGE_ENDPOINTS.agentsFile, {
      sessionId: 'session-r',
      contextId: boot.body.value.instructions.contextId,
      fileId: file.fileId,
      expectedRevision: file.revision,
      content: 'SAVED\n',
    })
    assert.equal(write.status, 409)
    assert.equal(write.body.code, 'agents-file-conflict', '窗口内的外部改写必须在 rename 前被拒')
    assert.match(write.body.message, /文件已被外部修改/)
    assert.equal(readFileSync(target, 'utf8'), 'EXTERNAL WRITE\n', '外部内容未被覆盖')
    t.mock.restoreAll()
    syncBuiltinESMExports()
    const fresh = await call(BRIDGE_ENDPOINTS.bootstrap, { sessionId: 'session-r' })
    const retry = await call(BRIDGE_ENDPOINTS.agentsFile, {
      sessionId: 'session-r', contextId: fresh.body.value.instructions.contextId,
      fileId: file.fileId, expectedRevision: fresh.body.value.instructions.files.find((item) => item.fileId === file.fileId).revision,
      content: 'RETRY SAVED\n',
    })
    assert.equal(retry.status, 200, '取消替换后释放锁，允许重新读取后的合法保存')
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(rootR, { recursive: true, force: true })
  }
})

test('同一部署根的双进程同版本保存最多一次成功，保留先提交正文', { timeout: 15000 }, async (t) => {
  const target = join(rootA, 'AGENTS.md')
  const { detectAgentsFiles, readAgentsFileSnapshot } = await import('../../src/host/agents-cards.ts')
  const file = detectAgentsFiles({ cwd: rootA }).find((item) => item.scope === 'project')
  const expectedRevision = readAgentsFileSnapshot(file).revision
  const source = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { writeAgentsFileChecked } from ${JSON.stringify(new URL('../../src/host/agents-cards.ts', import.meta.url).href)};
    const [file, expectedRevision, content] = JSON.parse(process.env.PT_SAVE);
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      process.send({ type: 'barrier' });
      fs.readSync(0, Buffer.alloc(1), 0, 1, null);
      return rename(...args);
    };
    syncBuiltinESMExports();
    const result = await writeAgentsFileChecked({ file, expectedRevision, content });
    process.send({ type: 'result', result }, () => process.disconnect());
  `
  function writer(content) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, PT_SAVE: JSON.stringify([file, expectedRevision, content]) },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const messages = [], waiters = []
    child.on('message', (message) => {
      if (waiters.length) waiters.shift().resolve(message)
      else messages.push(message)
    })
    const exited = new Promise((resolve) => child.once('exit', (code) => {
      for (const waiter of waiters.splice(0)) waiter.reject(new Error(`writer exited ${code}: ${stderr}`))
      resolve(code)
    }))
    t.after(async () => { if (child.exitCode === null) child.kill(); await exited })
    return {
      next: () => messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
      release: () => child.stdin.end('x'),
      exited,
    }
  }
  const first = writer('FIRST SAVED\n')
  assert.equal((await first.next()).type, 'barrier')
  const second = writer('SECOND SAVED\n')
  const competing = await second.next()
  first.release()
  const committed = await first.next()
  assert.equal(committed.result.ok, true)
  let rejected = competing
  if (competing.type === 'barrier') {
    second.release()
    rejected = await second.next()
  }
  assert.equal(await first.exited, 0)
  assert.equal(await second.exited, 0)
  assert.equal(rejected.result.ok, false, '同版本竞争不能双成功')
  assert.equal(rejected.result.status, 409)
  assert.equal(rejected.result.code, 'agents-file-conflict')
  assert.equal(readFileSync(target, 'utf8'), 'FIRST SAVED\n')
})

test('多主机官方指令标题后缀 on host "..." 按原路径拦截与改写导语', async () => {
  const { adaptOfficialInstructionIntros, filterOfficialInstructionMessages } = await import('../../src/runtime/official-instruction-filter.ts')
  const makeMsg = (changes, blocks) => ({
    id: 'inst-multi-host',
    role: 'user',
    source: { kind: 'agent-instructions', changes },
    content: blocks.map(text => ({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` })),
  })
  const baseline = makeMsg(
    [
      { action: 'set', scope: 'user-global', path: '~/.dsh/AGENTS.md' },
      { action: 'set', scope: '.', path: 'AGENTS.md' },
    ],
    [
      'Intro line.\n\nInstructions from: ~/.dsh/AGENTS.md on host "local"\n\nGLOBAL\n\nInstructions from: AGENTS.md on host "remote-box"\n\nPROJECT',
    ],
  )
  const filtered = filterOfficialInstructionMessages([baseline], path => path === '~/.dsh/AGENTS.md')
  assert.deepEqual(filtered.diagnostics, [])
  assert.equal(filtered.messages.length, 1)
  assert.equal(filtered.messages[0].source.changes.length, 1)
  assert.equal(filtered.messages[0].source.changes[0].path, 'AGENTS.md')
  assert.doesNotMatch(filtered.messages[0].content[0].text, /GLOBAL/)
  assert.match(filtered.messages[0].content[0].text, /Instructions from: AGENTS\.md on host "remote-box"/)

  const dropped = filterOfficialInstructionMessages([baseline], () => true)
  assert.deepEqual(dropped.diagnostics, [])
  assert.deepEqual(dropped.messages, [])

  const adapted = adaptOfficialInstructionIntros([baseline], () => 'CUSTOM INTRO')
  assert.match(adapted[0].content[0].text, /^<system-reminder>\nCUSTOM INTRO\n\nInstructions from: ~\/\.dsh\/AGENTS\.md on host "local"/)
})
