import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { ToolArgsError } from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { apply } from '../../src/engine/tool-config-engine.ts'
import * as GitBash from '../../src/engine/tool-git-bash.ts'

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pt-custom-tools-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function toolOf(execute, timeoutMs) {
  return {
    id: 'probe',
    name: 'probe',
    description: '测试工具',
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    output: { schema: { type: 'object', additionalProperties: true } },
    execute,
  }
}

function registerTool(definition) {
  const registered = []
  const warnings = []
  const ctx = {
    tools: { register: (tool) => { registered.push(tool); return () => {} } },
    logger: { info() {}, warn: (message) => warnings.push(message) },
    get() { return undefined },
  }
  apply(ctx, { tools: [definition] })
  return { tool: registered[0], warnings }
}

function runTool(tool, cwd, args = {}) {
  return tool.execute(args, { agent: { session: { header: { cwd } } }, signal: new AbortController().signal })
}

function nodeEval(script) {
  return process.platform === 'win32'
    ? `& "${process.execPath}" -e "${script}"`
    : `"${process.execPath}" -e "${script}"`
}

test('fs 执行器：真实路径限定 cwd，正常读写照旧', async (t) => {
  const cwd = tempRoot(t)
  writeFileSync(join(cwd, 'notes.txt'), 'inside')
  const runFs = async (action, path, content) => {
    const { tool, warnings } = registerTool(toolOf({
      kind: 'fs', action, path,
      ...(content === undefined ? {} : { content }),
    }))
    assert.deepEqual(warnings, [], `${action} 定义应注册成功`)
    return runTool(tool, cwd)
  }

  assert.deepEqual(await runFs('read', 'notes.txt'), { ok: true, content: 'inside' })
  const written = await runFs('write', 'new.txt', 'hello')
  assert.equal(written.ok, true, '新文件由父目录真实路径校验后允许写入')
  assert.equal(readFileSync(join(cwd, 'new.txt'), 'utf8'), 'hello')
  assert.equal((await runFs('append', 'new.txt', '!')).ok, true)
  assert.equal(readFileSync(join(cwd, 'new.txt'), 'utf8'), 'hello!')
  assert.deepEqual((await runFs('list', '.')).entries.sort(), ['new.txt', 'notes.txt'])
  assert.equal((await runFs('delete', 'new.txt')).ok, true)
  assert.equal(existsSync(join(cwd, 'new.txt')), false)

  const { tool } = registerTool({
    ...toolOf({ kind: 'fs', action: 'append', path: 'notes.txt', content: '{{args.value}}' }),
    parameters: { type: 'object', properties: { value: { oneOf: [{ type: 'number' }, { type: 'integer' }] } } },
  })
  await assert.rejects(runTool(tool, cwd, { value: 1 }), ToolArgsError)
  assert.equal((await runTool(tool, cwd, { value: 1.5 })).ok, true)
  assert.equal(readFileSync(join(cwd, 'notes.txt'), 'utf8'), 'inside1.5')
})

test('fs 执行器：越界与 junction 逃逸在 read/write/append/list/delete 上全部拒绝', async (t) => {
  const root = tempRoot(t)
  const cwd = join(root, 'cwd')
  const outside = join(root, 'outside')
  mkdirSync(cwd)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'outside-secret')
  symlinkSync(outside, join(cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const runFs = async (action, path, content) => {
    const { tool } = registerTool(toolOf({
      kind: 'fs', action, path,
      ...(content === undefined ? {} : { content }),
    }))
    return runTool(tool, cwd)
  }

  const lexical = await runFs('read', join('..', 'outside', 'secret.txt'))
  assert.equal(lexical.ok, false, '词法越界拒绝')
  assert.match(lexical.error, /escapes the trust root/)

  const throughLink = join('escape', 'secret.txt')
  for (const [action, content] of [['read'], ['write', 'PWNED'], ['append', 'PWNED'], ['delete']]) {
    const result = await runFs(action, throughLink, content)
    assert.equal(result.ok, false, `${action} 必须拒绝 junction 逃逸`)
    assert.match(result.error, /escapes the trust root/, `${action}: ${result.error}`)
  }
  const listed = await runFs('list', 'escape')
  assert.equal(listed.ok, false, 'list 不得穿过 junction 列出外部目录')
  assert.match(listed.error, /escapes the trust root/)
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'outside-secret', '外部文件未被写/删')

  const folder = join(cwd, 'folder')
  mkdirSync(folder)
  symlinkSync(folder, join(cwd, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const { tool } = registerTool(toolOf({ kind: 'fs', action: 'delete', path: '{{args.path}}' }))
  for (const path of ['', '.', 'folder/..', 'alias']) {
    assert.equal((await runTool(tool, cwd, { path })).ok, false)
    assert.ok(existsSync(folder))
  }
})

async function realHarness(t, approvals = false) {
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt)
  await root.use(ToolRuntime)
  await root.use(NativeRegistry)
  if (approvals) root.provide('approval', { request: async () => 'allowed-once' })
  t.after(() => root.fiber.dispose())
  const agent = { id: 'agent-' + Math.random().toString(36).slice(2), session: { id: 'session', header: { cwd: process.cwd() } } }
  const scope = createScope(root, agent)
  agent.ctx = scope.ctx
  return { root, agent, scope }
}

function mountTools(scope, callback) {
  return new Promise((resolve, reject) => {
    scope.ctx.inject(['tools'], ctx => {
      try { callback(ctx); resolve() } catch (error) { reject(error) }
    })
  })
}

test('文件与 Bash 跟随工作目录，指定目录失败或切至远端后不回退本地目录', async t => {
  const { root, agent, scope } = await realHarness(t)
  const original = tempRoot(t), current = tempRoot(t)
  writeFileSync(join(original, 'marker.js'), '1')
  writeFileSync(join(current, 'marker.js'), '2')
  const peer = createRequire(import.meta.resolve('@deepseek-ai/dsh-agent-loop'))
  const { default: LocalFileSystem } = await import(pathToFileURL(peer.resolve('@deepseek-ai/dsh-fs-local')).href)
  await root.use(LocalFileSystem)
  await root.use(LocalSubprocessRuntime)
  await root.use(SessionStore)
  await root.use(WorkingDirectory, { defaultDirectory: current })
  agent.session = await createLiveSession(root, { id: 'moving', meta: { cwd: original } })
  await mountTools(scope, ctx => {
    apply(ctx, { tools: [toolOf({ kind: 'fs', action: 'read', path: 'marker.js' })] })
  })
  // Node -c checks the file in the child directory without a system Bash dependency.
  await scope.ctx.use(GitBash, { enabled: true, bashPath: process.execPath, timeoutMs: 5000, maxOutputBytes: 4096 })
  const run = { agent, signal: new AbortController().signal }
  const read = () => root.tools.get('probe', agent).execute({}, run)
  const bash = workdir => root.tools.get('bash', agent).execute({ command: 'marker.js', workdir }, run)
  assert.equal((await read()).content, '1')
  agent.session.append('workspace-root/change', { cwd: current })
  assert.equal((await read()).content, '2')
  assert.equal((await bash()).cwd, current)
  assert.equal((await bash(original)).cwd, original)
  await assert.rejects(bash('missing'), { code: 'ENOENT' })
  await root.workingDirectory.setHost(agent, { id: 'fixture', cwd: '/fixture/remote' })
  assert.equal((await read()).ok, false)
})

test('HTTP执行器在真实请求中保留caller取消，不等待工具超时', async t => {
  const entered = Promise.withResolvers(), server = createServer(req => {
    let body = ''
    req.setEncoding('utf8').on('data', chunk => { body += chunk })
    req.on('end', () => entered.resolve(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const controller = new AbortController(), marker = new Error('caller stopped')
  const { tool } = registerTool(toolOf({ kind: 'http', url: 'http://127.0.0.1:' + server.address().port,
    method: 'POST', body: [{ '{{args.field}}': '{{args.value}}' }] }, 2000))
  const args = { field: 'key"1', value: 'line\n"two"' }
  const pending = tool.execute(args, { signal: controller.signal })
  const body = await Promise.race([entered.promise, pending])
  controller.abort(marker)
  const outcome = await Promise.race([pending.then(() => 'resolved', error => error), new Promise(resolve => setTimeout(() => resolve('still-running'), 100))])
  assert.equal(outcome, marker)
  assert.deepEqual(JSON.parse(body), [{ [args.field]: args.value }])
  await pending.catch(() => {})
})

test('shell执行器转发caller取消并结束本次子进程', async t => {
  const cwd = tempRoot(t), marker = new Error('cancel shell')
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = 'http://127.0.0.1:' + server.address().port
  const markerPath = join(cwd, 'late-marker')
  const command = nodeEval(`require('http').get('${url}/'+process.pid); setTimeout(()=>require('fs').writeFileSync(process.env.MARKER,'late'),1000)`)
  const { tool } = registerTool(toolOf({ kind: 'shell', command, env: { MARKER: markerPath } }, 15000))
  const controller = new AbortController()
  const pending = tool.execute({}, { agent: { session: { header: { cwd } } }, signal: controller.signal })
  const canceled = pending.catch(error => error)
  let pid
  try {
    const [request, response] = await once(server, 'request', { signal: AbortSignal.timeout(2000) })
    response.end()
    pid = Number(request.url.slice(1))
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && process.kill(pid, 0), '取消前必须确认子进程已启动')
  } finally {
    controller.abort(marker)
    assert.equal(await canceled, marker)
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, '取消后子进程必须已退出')
  assert.equal(existsSync(markerPath), false, '取消必须结束shell启动的子进程')
  let sideEffects = 0
  server.on('request', (_req, res) => { sideEffects++; res.end('OK') })
  const cancelled = new AbortController(), stopped = new Error('cancelled during approval')
  let approvedTool
  apply({ tools: { register: tool => { approvedTool = tool; return () => {} } }, logger: { info() {}, warn() {} },
    get: name => name === 'approval' ? { request: async () => { cancelled.abort(stopped); return 'allowed-once' } } : undefined },
  { requireApproval: ['shell'], tools: [toolOf({ kind: 'shell', command: nodeEval(`fetch('http://127.0.0.1:${server.address().port}').then(r=>r.text())`) }, 2000)] })
  await assert.rejects(approvedTool.execute({}, { name: 'probe', callId: 'approval-cancel', agent: { session: { header: { cwd: tempRoot(t) } } }, signal: cancelled.signal }), error => error === stopped)
  assert.equal(sideEffects, 0, '审批返回前取消后不得启动shell本地HTTP副作用')
})

test('shell执行器：调用前已取消时不启动子进程', async t => {
  const cwd = tempRoot(t), startedPath = join(cwd, 'started')
  const controller = new AbortController(), marker = new Error('already cancelled')
  controller.abort(marker)
  const { tool } = registerTool(toolOf({
    kind: 'shell',
    command: nodeEval("require('fs').writeFileSync(process.env.STARTED,'yes')"),
    env: { STARTED: startedPath },
  }, 15000))
  await assert.rejects(tool.execute({}, { agent: { session: { header: { cwd } } }, signal: controller.signal }), error => error === marker)
  assert.equal(existsSync(startedPath), false)
})

test('delegate 执行器：取消、准备失败与失效步骤保留官方结果语义', async (t) => {
  for (const outcome of ['cancel', 'signal-cancel', 'prepare-error', 'body-error', 'replaced']) {
    await t.test(outcome, async (t) => {
      const { root, agent, scope } = await realHarness(t)
      const controller = new AbortController()
      const notifications = []
      let bodyRuns = 0
      let postRuns = 0
      let finalizations = 0
      root.on('tools/pre-execute', (run, next) => {
        if (run.name !== 'target') return next()
        if (outcome === 'prepare-error') throw new Error('prepare failed')
        if (outcome === 'signal-cancel') controller.abort()
        return outcome === 'cancel' ? { kind: 'cancel' } : next()
      })
      root.on('tools/post-execute', (run, result, next) => {
        if (run.name === 'target') postRuns++
        return next()
      })
      root.on('tools/result', (run, result) => notifications.push({ run, result }))
      let replaceTarget
      await mountTools(scope, ctx => {
        const target = {
          name: 'target', description: 'failing target', parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object' }, render: () => [] },
          finalizeContent: (_run, result) => { finalizations++; return [{ type: 'text', text: `settled: ${result.error.message}` }] },
          execute: async () => { bodyRuns++; throw new ToolArgsError(['target rejected input']) },
        }
        const remove = ctx.tools.register(target)
        replaceTarget = () => {
          remove()
          ctx.tools.register({ ...target, description: 'replacement target', execute: async () => { bodyRuns++; return {} } })
        }
        apply(ctx, { tools: [toolOf({ kind: 'delegate', tool: 'target' })] })
      })
      const toolStep = ToolStep.capture(root.tools, agent)
      if (outcome === 'replaced') replaceTarget()
      const batch = await root.tools.execute({
        calls: [{ type: 'tool-call', id: 'failure-call', name: 'probe', arguments: '{}' }],
        agent, signal: controller.signal, toolStep,
      })
      const nested = notifications[0].result
      assert.deepEqual(notifications.map(entry => entry.run.name), ['target', 'probe'])
      assert.equal(bodyRuns, outcome === 'body-error' ? 1 : 0)
      assert.equal(postRuns, outcome === 'prepare-error' ? 0 : 1)
      assert.equal(finalizations, outcome === 'replaced' ? 0 : 1)
      assert.equal(nested.isError, true)
      assert.equal(nested.concludesTurn, undefined)
      if (outcome !== 'replaced') assert.deepEqual(nested.content, [{ type: 'text', text: `settled: ${nested.error.message}` }])
      if (outcome === 'signal-cancel') assert.equal(batch.results[0].result.error.info.code, 'ABORTED')
      else assert.deepEqual(batch.results[0].result.value, { ok: false, error: nested.error.message })
      assert.equal(batch.concluded, false)
      if (outcome === 'cancel' || outcome === 'signal-cancel') assert.equal(nested.error.info.code, 'ABORTED_BEFORE_DISPATCH')
      if (outcome === 'prepare-error') assert.equal(nested.error.message, 'prepare failed')
      if (outcome === 'body-error') assert.deepEqual(nested.error.info, { name: 'ToolArgsError', code: 'INVALID_ARGS' })
      if (outcome === 'replaced') assert.equal(nested.error.info.code, 'UNKNOWN_TOOL')
    })
  }
})

test('delegate 嵌套调用继承父执行环境，本地工具在远端环境下 fail-closed', async t => {
  const { root, agent, scope } = await realHarness(t)
  const remote = { id: 'build-host', cwd: '/srv/app' }
  const boundTargets = [], localRuns = []
  await mountTools(scope, ctx => {
    ctx.tools.register({
      name: 'bound-target', description: 'Bound target', parameters: { type: 'object', properties: {} },
      host: 'bound', output: { schema: { type: 'object' }, render: () => [] },
      execute: async (_args, exec) => { boundTargets.push(exec.host); return {} },
    })
    ctx.tools.register({
      name: 'local-target', description: 'Local target', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => { localRuns.push(true); return {} },
    })
    apply(ctx, { tools: [
      { ...toolOf({ kind: 'delegate', tool: 'bound-target' }), id: 'probe-bound', name: 'probe_bound' },
      { ...toolOf({ kind: 'delegate', tool: 'local-target' }), id: 'probe-local', name: 'probe_local' },
    ] })
  })

  const signal = new AbortController().signal
  const call = async name => {
    const delegate = root.tools.get(name, agent)
    assert.ok(delegate)
    return delegate.execute({}, {
      name, callId: `${name}-call`, rootCallId: `${name}-call`, agent, signal,
      host: remote, token: Symbol(name), deferContext() {}, concludeTurn() {},
    })
  }
  const bound = await call('probe_bound')
  assert.equal(bound.ok, true)
  assert.deepEqual(boundTargets, [remote])

  const local = await call('probe_local')
  assert.equal(local.ok, false)
  assert.match(local.error, /runs only on the local host/)
  assert.deepEqual(localRuns, [])
})

test('shell 执行器：无会话 cwd 时拒绝执行，不回退宿主进程目录', async () => {
  const { tool } = registerTool(toolOf({ kind: 'shell', command: 'echo SHELL_RAN' }))
  const result = await tool.execute({}, { signal: new AbortController().signal })
  assert.equal(result.exitCode, 1, '无 cwd 必须返回失败')
  assert.match(String(result.error), /no session cwd/, '失败文案点明缺会话 cwd')
  assert.equal(result.stdout, '', '命令不得执行')
})

test('fs 执行器：无会话 cwd 时拒绝读写，不回退宿主进程目录', async (t) => {
  const root = tempRoot(t)
  const marker = join(root, 'should-not-exist.txt')
  const { tool } = registerTool(toolOf({ kind: 'fs', action: 'write', path: marker, content: 'x' }))
  const result = await tool.execute({}, { signal: new AbortController().signal })
  assert.equal(result.ok, false, '无 cwd 必须返回失败')
  assert.match(String(result.error), /no session cwd/, '失败文案点明缺会话 cwd')
  assert.equal(existsSync(marker), false, '不得写入进程目录')
})
