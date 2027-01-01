import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { compileRulePlan, compileRules, instantiateCompiledRules } from '../../src/engine/rule-spec.ts'
import { createRuleRuntime } from '../../src/engine/rule-runtime.ts'
import { delegationLimitsStatus } from '../../src/engine/delegation-limits.ts'
import { installOfficialToolLimitOwners } from '../../src/engine/official-tool-limit-owners.ts'
import { SESSION_ACTIVITIES_SERVICE, MEMORY_MAINTENANCE_SERVICE, toolServiceName } from '../../src/engine/service-names.ts'
import { installSessionActivities } from '../../src/runtime/session-activities.ts'

function assertNotice(source, location) {
  assert.equal(source.kind, 'prompt-tool')
  assert.equal(source.form, 'notice')
  const keys = ['moduleId', 'ruleId', 'actionId', 'sessionId', 'plugin', 'dedupeKey']
  assert.deepEqual(Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]])), location)
}

const require = createRequire(import.meta.url)
const peerRequire = createRequire(require.resolve('@deepseek-ai/dsh-agent-loop'))
const peer = name => import(pathToFileURL(peerRequire.resolve(name)).href)
const [{ default: Llm, LlmAdapter }, { default: Agents }, { default: Sessions }, { default: Projections },
  { default: Prompt }, { default: Tools }, Native, { default: Loop }, Persistence,
  { default: SessionDataPersisted }, { default: Subagents }, Spawn, Tool] = await Promise.all([
  peer('@deepseek-ai/dsh-llm'), peer('@deepseek-ai/dsh-agent'), peer('@deepseek-ai/dsh-session-store'), peer('@deepseek-ai/dsh-session-projection'),
  peer('@deepseek-ai/dsh-system-prompt'), peer('@deepseek-ai/dsh-tools'), peer('@deepseek-ai/dsh-tool-registry-native'),
  peer('@deepseek-ai/dsh-agent-loop'), peer('@deepseek-ai/dsh-session-persistence-jsonl'),
  peer('@deepseek-ai/dsh-session-data-persisted'), peer('@deepseek-ai/dsh-subagent'),
  import('@deepseek-ai/dsh-subagent-spawn-in-process'), import('@deepseek-ai/dsh-tool-subagent'),
])

test('ST 角色与预设转入 pre-step 后按 user 持久化，重载仍可继续对话', async t => {
  const { convertStToModuleWithReport } = await import('../../src/host/sillytavern.ts')
  const { createUserMessage } = await peer('@deepseek-ai/dsh-llm')
  const home = mkdtempSync(join(tmpdir(), 'pt-st-'))
  const root = new Context()
  let handle
  t.after(async () => {
    await handle?.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await root.use(Sessions)
  await root.use(Persistence, { root: home })
  for (const service of [SessionDataPersisted, Llm, Projections, Prompt, Tools, Native, Agents, Loop]) await root.use(service)
  const requests = []
  class Model extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream(request) {
      requests.push(request.messages)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['fixture'], new Model())
  const agentOptions = { provider: 'fixture', model: 'local' }
  handle = await root.agents.create({ sessionId: 'st', meta: { cwd: home }, agentOptions })
  const turn = async (agent, text) => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
  }
  const { spec: card } = convertStToModuleWithReport({ data: {
    name: 'ST', first_mes: 'GREETING', alternate_greetings: ['ALTERNATE'], mes_example: '<START>\n{{char}}: EXAMPLE',
    extensions: { depth_prompt: { prompt: 'DEPTH' } },
    character_book: { entries: [{ id: 1, constant: true, content: 'LORE', extensions: { role: 2, position: 4 } }] },
  } }, 'card')
  const { spec: preset } = convertStToModuleWithReport({ prompts: [
    { identifier: 'intro', role: 'assistant', content: 'INTRO' },
  ] }, 'preset')
  const rules = [...card.rules, ...preset.rules]
  const runtime = createRuleRuntime(handle.agent.ctx, { agent: handle.agent })
  runtime.replace([{ moduleId: 'st', rules: compileRules(rules.map(rule => ({ ...rule, enabled: true }))) }])
  await turn(handle.agent, 'first')
  runtime.dispose()
  await handle.dispose()
  handle = await root.agents.resume({ resumeSessionId: 'st', agentOptions })
  const restored = handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message')
  assert.ok(restored.every(event => event.data.role === 'user'))
  await turn(handle.agent, 'second')
  assert.equal(requests.length, 2)
  const text = requests[1].filter(m => m.role === 'user').flatMap(m => m.content.map(block => block.text)).join('\n')
  for (const value of ['GREETING', 'ALTERNATE', 'EXAMPLE', 'DEPTH', 'LORE', 'INTRO', 'second']) assert.ok(text.includes(value), value)
  const depth = card.rules.find(rule => rule.id === 'st-depth-prompt')
  assert.equal(depth.enabled, false)
  assert.equal(depth.then[0].config.params.source.original.role, 'system')
  assert.equal(preset.rules[0].then[0].config.position, 'before-all')
})

test('自定义模块通过真实 Agent 记录、追溯、投递并整理跨会话记忆', { timeout: 30000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'module-record-'))
  const dir = join(home, 'modules', 'alice')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: [module-data]\nrules: []\n')
  const { commitModuleDefinition, loadModuleDefinition, restoreModuleRules } = await import('../../src/host/module-slices.ts')
  restoreModuleRules(dir)
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const { createUserMessage, createAssistantMessage, createToolResultMessage } = await peer('@deepseek-ai/dsh-llm')
  const { openMemoryKnowledge } = await import('../../src/host/memory-knowledge.ts')
  const { installMemoryRuntime } = await import('../../src/runtime/memory-runtime.ts')
  const { registerTuiCommand } = await import('../../src/runtime/tui.ts')
  const Commands = await peer('@deepseek-ai/dsh-commands')
  const { registerDataTools } = await import('../../src/runtime/module-data-tools.ts')
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(SessionDataPersisted)
  for (const plugin of [Llm, Projections, Prompt, Tools, Native, Agents, storage.default]) await root.use(plugin)
  await root.use(Commands.default)
  const sharedModel = { model: { provider: 'shared', model: 'general' }, reasoningEffort: 'high' }
  await root.use(AuxiliaryModel, sharedModel)
  await root.use(json, { root: join(home, 'storage') })
  await root.use(domain, { backend: 'json' })
  await root.use(Loop)
  let modelCalls = 0
  const auxiliary = []
  const organizerReplies = []
  let taskGate
  const failedFinishes = new Map([
    ['truncated', { kind: 'max-tokens' }],
    ['tool-request', { kind: 'tool-calls' }],
    ['timeout', { kind: 'error', failure: { code: 'TIMEOUT', message: 'private provider detail' } }],
    ['unknown', { kind: 'fixture-unknown' }],
    ['empty-output', { kind: 'stop' }],
  ])
  const primaryRequests = []
  const programs = []
  let heldAuxiliary = false, holdAt = 0, omitUsage = false
  class Model extends LlmAdapter {
    async resolveModel(provider, id) {
      const levels = provider === 'fixture' ? ['ultra'] : ['off', 'high']
      return { provider, id, name: id, reasoning: { efforts: levels.map(id => ({ id, name: id })) } }
    }
    async *stream(request) {
      modelCalls++
      if (request.purpose) auxiliary.push(request)
      else primaryRequests.push(structuredClone(request.messages))
      if (request.purpose === 'module-auxiliary') await taskGate?.promise
      if (!request.purpose && programs.length) {
        const program = programs.shift()
        const code = typeof program === 'function' ? program(JSON.parse(request.messages.findLast(row => row.role === 'tool').content[0].text)) : program
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'record-' + modelCalls, name: 'run_code', arguments: JSON.stringify({ code, description: 'record facts' }) } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (request.purpose && (heldAuxiliary || auxiliary.length === holdAt)) await new Promise((_, reject) => {
        if (request.signal.aborted) reject(request.signal.reason)
        else request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      if (request.model === 'held') await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))
      const reply = request.purpose === 'memory-organize' ? organizerReplies.shift() : undefined
      yield { type: 'block-end', index: 0, block: { type: 'text', text: request.model === 'empty-output' ? '' : reply ?? 'fixture response' } }
      if (request.purpose && !omitUsage) yield { type: 'usage', usage: { inputTokens: 13, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 2, totalTokens: 23 } }
      yield { type: 'finish', reason: failedFinishes.get(request.model) ?? { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['fixture', 'shared', 'dedicated'], new Model())
  root.provide('workingDirectory', { get: session => session.header.cwd ?? home, ensure: async () => home, set: async () => home })
  await root.use(Subagents)
  await root.use(Spawn, { providerName: 'spawn' })
  await root.use(Tool, { provider: 'spawn', maxDepth: 3, agentOptions: { provider: 'fixture', model: 'held' } })
  const handle = await root.agents.create({ sessionId: 'record-parent', agentOptions: { provider: 'fixture', model: 'normal', reasoningEffort: 'ultra' }, meta: { cwd: home } })
  const agent = handle.agent
  const handles = [handle]
  let failDerived = false, failPublication = false, onPublishedCharge
  const facility = { async open(definition) {
    const domain = await root.storageDomain.open(definition)
    return { close: () => domain.close(), table(name) {
      const table = domain.table(name)
      return new Proxy(table, { get(target, key) {
        if (key === 'put') return async (id, value) => {
          if (value.attempts?.at(-1)?.state === 'published') onPublishedCharge?.()
          if (failPublication && value.publications?.length) { failPublication = false; throw new Error('injected publication CAS failure') }
          if (failDerived && definition.name === 'prompt_tool_module_data') { failDerived = false; throw new Error('injected derived persistence failure') }
          return target.put(id, value)
        }
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
  } }
  let replaceEvidence = false, replacedSeq = -1, evidenceObservation, evidenceLoads = 0
  const loadKnowledgeSession = async id => {
    evidenceLoads++
    if (evidenceObservation) await evidenceObservation(id)
    const session = root.sessions.get(id)
    const events = session?.snapshotEvents().map(event => replaceEvidence && event.seq === replacedSeq ? { ...event, data: { ...event.data, replacement: true } } : event)
    return events && { id, header: session.header, snapshotEvents: () => events }
  }
  const initializationError = new Error('injected knowledge open failure')
  let assistedClosed = false
  await assert.rejects(openMemoryKnowledge({ async open(definition) {
    if (definition.name === 'prompt_tool_module_data') throw initializationError
    const opened = await root.storageDomain.open(definition)
    return { table: name => opened.table(name), async close() { await opened.close(); assistedClosed = true; throw new Error('injected cleanup failure') } }
  } }, loadKnowledgeSession), error => error === initializationError)
  assert.equal(assistedClosed, true, '知识域初始化失败须释放已打开的真实辅助预算域')
  let owner = await openMemoryKnowledge(facility, loadKnowledgeSession)
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const variables = await openSessionVariables(root.storageDomain)
  t.after(() => variables.dispose())
  t.after(async () => { await root.subagents.drainDescendants([agent]); for (const handle of handles) await handle.dispose(); await owner.dispose(); await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const secondDir = join(home, 'modules', 'bob')
  const host = { root: join(home, 'modules'), target: (_exec, id) => id === 'bob' ? { id, dir: secondDir } : { id: 'alice', dir } }
  const activities = installSessionActivities(root)
  root.provide(SESSION_ACTIVITIES_SERVICE, activities)
  const { installPreStepCoordinator } = await import('../../src/runtime/pre-step-coordinator.ts')
  const coordinator = installPreStepCoordinator(root)
  const { installRuleActivities } = await import('../../src/runtime/rule-activities.ts')
  const mounted = ['alice']
  const modulesOf = id => root.agents.get(id) ? mounted : []
  installRuleActivities(root, host.root, activities, modulesOf, () => variables)
  const observation = installMemoryRuntime(root, host, modulesOf, () => variables, () => owner)
  registerDataTools(root, host, observation, () => variables, () => owner)
  await root.use({ name: 'command-cas-test', inject: ['commands'], apply: scope => {
    registerTuiCommand(scope, () => [], () => ({ available: true, providers: ['fixture'] }), async () => ({}), id => id === 'alice' ? dir : '', undefined, undefined, () => owner)
  } })
  await new Promise(resolve => setImmediate(resolve))
  const signal = new AbortController().signal
  let lookupId = 0
  const runLookup = async (args, name = 'read_data', from = agent, id = 'lookup-' + ++lookupId) => {
    const call = { type: 'tool-call', id, name, arguments: JSON.stringify({ moduleId: 'alice', ...args }) }
    return (await root.tools.execute({ ...(from && { agent: from }), signal, calls: [call] })).results[0].result
  }
  const lookup = async (...args) => {
    const result = await runLookup(...args)
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  const command = async (request, target = agent) => (await root.commands.execute(target, '/prompt-tool knowledge ' + JSON.stringify({ moduleId: 'alice', ...request }), [], signal)).result
  const status = async () => {
    const result = await command({ action: 'status' })
    assert.equal(result.kind, 'success', result.text)
    return JSON.parse(result.text)
  }
  const initial = await status()
  assert.equal(initial.continuity.enabled, true)
  assert.ok(initial.revision)
  const manage = action => owner.manage(dir, { moduleId: 'alice', ...action, expectedRevision: owner.status(dir).revision }, agent.session.id, signal)
  const send = async input => {
    const message = typeof input === 'string' ? createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: 'user' } }) : input
    agent.send(message, 'next-turn', true)
    await agent.whenIdle()
  }
  const maintenance = root.get(MEMORY_MAINTENANCE_SERVICE)
  const overview = sessionId => activities.snapshot(sessionId).items.find(item => item.producerId === 'memory-overview')
  const message = createUserMessage({ content: [{ type: 'text', text: 'keep this project decision' }], source: { kind: 'user' } })
  await send(message)
  const { createSourceRetrievalProvider } = await import('../../src/runtime/source-retrieval.ts')
  const retrieval = createSourceRetrievalProvider(host, loadKnowledgeSession, () => owner)
  const releaseTestRetrieval = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, { agent, moduleId: 'alice', sourceModuleDir: dir })
  t.after(releaseTestRetrieval)
  const search = async query => {
    const callId = 'recall-' + query
    agent.session.append('tool/call', { callId, name: 'search_sources', arguments: JSON.stringify({ moduleId: 'alice', query }) })
    const result = await runLookup({ query }, 'search_sources', agent, callId)
    assert.equal(result.isError, false, JSON.stringify(result))
    agent.session.append('tool/result', { message: createToolResultMessage({ callId, content: [{ type: 'text', text: JSON.stringify(result.value) }], isError: false }) }, { surfaceOp: 'append' })
    return result.value
  }
  const privateAssistant = agent.session.append('assistant/message', { message: createAssistantMessage({ source: { provider: 'fixture', model: 'normal' }, content: [{ type: 'reasoning', text: 'PRIVATE REASONING MARKER' }, { type: 'text', text: 'PUBLIC ASSISTANT MARKER' }] }), stream: [{ text: 'PRIVATE STREAM MARKER' }] }, { surfaceOp: 'append' })
  agent.session.append('user/message', { id: 'injected-context', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'DERIVED CONTEXT MARKER' }] }, { surfaceOp: 'append' })
  agent.session.append('tool/call', { callId: 'external-fact', name: 'fixture_external', arguments: '{}' })
  const external = agent.session.append('tool/result', { message: createToolResultMessage({ callId: 'external-fact', content: [{ type: 'text', text: 'EXTERNAL OBSERVATION MARKER' }], isError: false }) }, { surfaceOp: 'append' })
  agent.session.append('tool/call', { callId: 'derived-state', name: 'write_data', arguments: JSON.stringify({ action: 'learn' }) })
  agent.session.append('tool/result', { message: createToolResultMessage({ callId: 'derived-state', content: [{ type: 'text', text: 'DERIVED LEARNING MARKER' }], isError: false }) }, { surfaceOp: 'append' })
  agent.session.append('tool/call', { callId: 'record-recall', name: 'read_data', arguments: JSON.stringify({ action: 'recall', query: 'fixture' }) })
  agent.session.append('tool/result', { message: createToolResultMessage({ callId: 'record-recall', content: [{ type: 'text', text: 'DERIVED RECALL MARKER' }], isError: false }) }, { surfaceOp: 'append' })
  assert.deepEqual((await search('PUBLIC ASSISTANT MARKER')).hits, [], '本回合助手输出不能被同回合搜索自召回')
  await send('next retrieval turn')
  const publicHits = (await search('PUBLIC ASSISTANT MARKER')).hits
  assert.equal(publicHits.length, 1)
  assert.equal(publicHits[0].reference.seqs[0], privateAssistant.seq)
  assert.doesNotMatch(publicHits[0].content, /PRIVATE REASONING|PRIVATE STREAM|tool-call/)
  assert.deepEqual((await search('DERIVED CONTEXT MARKER')).hits, [], '已注入的上下文不回流')
  assert.deepEqual((await search('PRIVATE REASONING MARKER')).hits, [])
  assert.deepEqual((await search('PRIVATE STREAM MARKER')).hits, [])
  assert.deepEqual((await search('DERIVED LEARNING MARKER')).hits, [])
  assert.deepEqual((await search('DERIVED RECALL MARKER')).hits, [], '检索回执不作为新证据')
  const externalHits = (await search('EXTERNAL OBSERVATION MARKER')).hits
  assert.deepEqual(externalHits.map(hit => hit.reference.seqs[0]), [external.seq], '真实工具执行观察保留且不接纳伪作者')
  assert.match(externalHits[0].content, /fixture_external/)
  assert.deepEqual((await search('next retrieval turn')).hits.map(hit => hit.reference.seqs[0]), [agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source?.kind === 'user').seq], '搜索回执不回灌为下一次搜索证据')
  const open = reference => runLookup({ reference }, 'open_reference')
  assert.equal((await open(externalHits[0].reference)).value.content, externalHits[0].content, '未写账的工具观察可在当前会话追溯')
  const opened = await open(publicHits[0].reference)
  assert.equal(opened.isError, false, JSON.stringify(opened))
  assert.equal(opened.value.content, publicHits[0].content, '新引用回取与搜索使用相同公开投影')
  const { makeSessionReference } = await import('../../src/engine/retrieval-reference.ts')
  const explicitReference = makeSessionReference('alice', agent.session.id, agent.session.snapshotEvents(), [privateAssistant.seq])
  const explicitOpened = await open(explicitReference)
  assert.equal(explicitOpened.isError, false, '既有显式原事件引用保持版本和偏移协议')
  assert.equal(explicitOpened.value.content, JSON.stringify(privateAssistant))
  const timelineResult = await runLookup({ mode: 'timeline', query: 'PUBLIC ASSISTANT MARKER' }, 'search_sources')
  assert.equal(timelineResult.isError, false, JSON.stringify(timelineResult))
  assert.deepEqual(timelineResult.value.hits.map(hit => hit.content), [publicHits[0].content])
  await send(message)
  let fresh = await root.agents.create({ sessionId: 'record-new-main', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: join(home, 'modules') } })
  handles.push(fresh)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'new cross-project material' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  const call = (id = 'stable-operation') => runLookup({ action: 'append', type: 'fact', text: 'project decision' }, 'write_data', agent, id)
  const unmountFresh = retrieval.mount(fresh.agent.ctx, { paths: [], sessions: [] }, { agent: fresh.agent, moduleId: 'alice', sourceModuleDir: dir })
  try {
    assert.deepEqual((await runLookup({ query: 'EXTERNAL OBSERVATION MARKER' }, 'search_sources', fresh.agent)).value.hits, [])
    assert.equal((await runLookup({ reference: externalHits[0].reference }, 'open_reference', fresh.agent)).isError, true, '临时检索引用不能跨会话打开')
  } finally { unmountFresh() }
  assert.equal((await runLookup({ action: 'append', type: 'fact', text: 'unexpected' }, 'read_data')).isError, true)
  failDerived = true
  const firstWrite = await call()
  assert.equal(firstWrite.value.persisted, true)
  assert.equal(firstWrite.value.appended, true)
  assert.equal(firstWrite.value.derived.state, 'failed')
  assert.deepEqual(owner.recording(dir),
    { persisted: 1, pending: 1 }, '写入状态失败后仍可从账本恢复待整理记录')
  await owner.dispose()
  const beforeRecovery = evidenceLoads
  owner = await openMemoryKnowledge(facility, loadKnowledgeSession)
  assert.equal(evidenceLoads, beforeRecovery, '首笔状态写入失败后冷启动不加载历史正文')
  const [entry] = (await lookup({ action: 'list' })).entries
  const { duplicateUserModule } = await import('../../src/host/module-catalog.ts')
  const copy = duplicateUserModule('alice', host.root)
  assert.equal(copy.ok, true)
  mounted.push(copy.id)
  const copyPending = activities.snapshot(agent.session.id).items.find(item => item.producerId === 'memory-overview' && item.navigate?.moduleId === copy.id)
  assert.equal(copyPending?.value, '1', '副本首次写入前就显示已有记录积压')
  mounted.pop()
  const first = await call()
  assert.equal(first.isError, false, JSON.stringify(first))
  assert.equal(first.value.reference.entryId, entry.id)
  assert.equal(first.value.appended, false)
  assert.equal((await lookup({ action: 'list' })).total, 1, '重放已恢复的首笔操作不重复记账')
  assert.equal(first.value.persisted, true)
  assert.equal(first.value.reference.rootMessageId, message.id)
  assert.equal(overview(agent.session.id)?.value, '1')
  assert.equal(activities.snapshot(agent.session.id).items.length, 1)
  const commandAgentHandle = await root.agents.create({ sessionId: 'command-cas', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: home } })
  handles.push(commandAgentHandle)
  const commandAgent = commandAgentHandle.agent
  const active = await status()
  assert.equal(active.continuity.enabled, true)
  const commandRevision = active.revision
  const disabled = await command({ action: 'disable', expectedRevision: commandRevision }, commandAgent)
  assert.equal(disabled.kind, 'success', disabled.text)
  assert.equal((await command({ action: 'enable', expectedRevision: commandRevision }, commandAgent)).kind, 'error')
  const off = await status()
  assert.equal(off.continuity.enabled, false)
  const commandEnabled = await command({ action: 'enable', expectedRevision: off.revision }, commandAgent)
  assert.equal(commandEnabled.kind, 'success', JSON.stringify(commandEnabled))
  const openedSessions = new Set()
  evidenceObservation = id => openedSessions.add(id)
  for (const invalid of [
    { action: 'consolidate' }, { action: 'consolidate', refs: Array(201).fill(first.value.reference.entryId) },
    { action: 'learn', layer: 'experience', ref: first.value.reference.entryId, assessment: { counterRefs: 1 } },
  ]) {
    const rejected = await runLookup({ ...invalid, text: '非法引用', expectedRevision: owner.status(dir).revision }, 'write_data')
    assert.equal(rejected.isError, true)
    assert.doesNotMatch(rejected.error.message, /not iterable/)
  }
  assert.equal(openedSessions.size, 0, '引用形状和数量校验先于原文读取')
  const recalled = await lookup({ action: 'recall', query: 'project decision' })
  assert.deepEqual(recalled.entries.map(row => row.id), [first.value.reference.entryId])
  assert.ok(Buffer.byteLength(JSON.stringify(recalled)) <= 2048)
  const detail = await lookup({ action: 'detail', targetId: recalled.entries[0].id })
  assert.equal(detail.entry.text, 'project decision')
  assert.deepEqual(await lookup({ action: 'detail', targetId: entry.id }, 'read_data', null), detail, '按模块读取记录无需会话')
  assert.ok(Buffer.byteLength(JSON.stringify(detail)) <= 4096)
  assert.deepEqual((await lookup({ action: 'resume' })).entries, [])
  await lookup({ action: 'list' })
  await retrieval.refresh(agent, 'alice', signal)
  assert.deepEqual([...openedSessions], [], '查正式记忆和刷新索引不能打开历史')
  const original = await lookup({ reference: detail.reference }, 'open_reference')
  assert.match(original.content, /keep this project decision/)
  assert.deepEqual([...openedSessions], [agent.session.id], '只核实原记录的来源会话')
  const propose = args => runLookup({ action: 'learn', expectedRevision: owner.status(dir).revision, ...args }, 'write_data')
  const learn = async args => {
    const result = await propose(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value.learning
  }
  const learned = await learn({ text: 'Keep answers concise', layer: 'editorial', ref: first.value.reference.entryId })
  assert.equal(learned.state, 'candidate')
  assert.equal(owner.learning(dir).length, 0)
  await manage({ action: 'learning-confirm', learningId: learned.id })
  assert.deepEqual((await lookup({ action: 'recall', query: 'concise' }, 'read_data', fresh.agent)).entries.map(row => row.id), [learned.id])
  const learningDetail = await lookup({ action: 'detail', targetId: learned.id })
  assert.equal(learningDetail.reference.targetId, first.value.reference.entryId)

  replacedSeq = first.value.reference.seq
  for (const missing of [false, true]) {
    replaceEvidence = !missing
    evidenceObservation = missing ? () => { throw new Error('fixture unavailable history') } : undefined
    assert.equal((await open(detail.reference)).isError, true)
    const unchanged = await lookup({ action: 'detail', targetId: entry.id }, 'read_data', fresh.agent)
    assert.equal(unchanged.entry.text, 'project decision')
    assert.equal(owner.learning(dir)[0].id, learned.id)
  }
  replaceEvidence = false
  evidenceObservation = undefined

  const { createModuleVariableAdapter } = await import('../../src/runtime/module-variable-adapter.ts')
  const { renderTemplate } = await import('../../src/engine/template-frame.ts')
  const variableStore = createModuleVariableAdapter(host.root, { sessionVariables: () => variables })
  const sessionVars = args => lookup({ resource: 'variable', scope: 'session', ...args },
    ['set', 'delete'].includes(args.action) ? 'write_data' : 'read_data', fresh.agent)
  const key = 'draft.stage'
  const initialVars = await sessionVars({ action: 'list' })
  const changeStage = async value => {
    const { revisions } = await sessionVars({ action: 'list' })
    return sessionVars({ action: value === null ? 'delete' : 'set', key, expectedRevisions: revisions, ...(value === null ? {} : { value }) })
  }
  assert.equal((await runLookup({ resource: 'variable', scope: 'session', action: 'set', key, value: 'unexpected', expectedRevisions: initialVars.revisions }, 'read_data', fresh.agent)).isError, true)
  await changeStage('PROOF')
  assert.equal((await sessionVars({ action: 'get', key })).value, 'PROOF')
  assert.equal((await lookup({ resource: 'variable', scope: 'session', action: 'get', key }, 'read_data')).value, null)
  assert.equal((await runLookup({ resource: 'variable', scope: 'session', action: 'delete', key, expectedRevisions: initialVars.revisions }, 'write_data', fresh.agent)).isError, true)
  for (const query of ['DRAFT', 'proof']) {
    assert.deepEqual((await sessionVars({ action: 'list', query })).variables, { [key]: 'PROOF' })
  }
  assert.deepEqual((await sessionVars({ action: 'list', query: 'unmatched' })).variables, {})
  const fileRequest = { resource: 'file', path: 'data/review.jsonl' }
  const entryData = { stage: 'proof', reviewed: true }
  await lookup({ ...fileRequest, entry: entryData }, 'write_data')
  assert.equal((await runLookup({ ...fileRequest, content: 'unexpected' }, 'read_data')).isError, true)
  const reviewFile = await lookup(fileRequest, 'read_data', fresh.agent)
  assert.deepEqual(JSON.parse(reviewFile.content), entryData)
  const stageTemplate = '{{session.get::draft.stage}}'
  assert.equal(renderTemplate({ id: 'stage', ruleId: 'stage', texts: [stageTemplate], moduleId: 'alice', variableStore }, { agent: fresh.agent, signal }), 'PROOF')

  let learningRuntime = createRuleRuntime(fresh.agent.ctx, { agent: fresh.agent, variableStore, warnOnce: message => { throw new Error(message) } })
  t.after(() => learningRuntime.dispose())
  const learningRules = [{ moduleId: 'alice', rules: compileRules([{ id: 'self', then: [{ id: 'self', kind: 'inject-text', config: { layer: 'runtime-context', strategy: 'placeholder', fill: 'memory-context', text: 'FIXED CONTEXT', params: { includeLearning: true } } }, { id: 'persona', kind: 'persona', prefix: 'USER BASE' }] }], { moduleId: 'alice' }) }]
  learningRuntime.replace(learningRules)
  const self = async () => {
    const context = { agent: fresh.agent, scope: scopeOf(fresh.agent.ctx), signal }
    const toolStep = ToolStep.capture(fresh.agent.ctx.tools, fresh.agent)
    return JSON.stringify(await fresh.agent.ctx.systemPrompt.assemble({ ...context, toolStep }))
  }
  const beforeDeliveryReads = evidenceLoads
  const contextSelf = await self()
  assert.match(contextSelf, /Keep answers concise/)
  assert.match(contextSelf, /FIXED CONTEXT/)
  const changeSource = { ruleId: 'self-changes', includeLearning: true }
  const changeRule = (id, text, params) => ({ id, then: [{
    id: 'shared-inject', kind: 'inject-text', config: { layer: 'pre-step', strategy: 'placeholder', fill: 'memory-context-changes', text, params, dedupe: 'none', mergeMode: 'separate' },
  }] })
  const selfRules = (text = '', options = {}) => [{ moduleId: 'alice', rules: compileRules([
    changeRule(changeSource.ruleId, text, { includeLearning: true }),
    changeRule('second-rule', 'INDEPENDENT CONTEXT', {}),
  ], { moduleId: 'alice', ...options }) }]
  const changeRules = selfRules()
  const deliveryRetrieval = root.get(toolServiceName('retrieval'))
  const retrievalStatus = deliveryRetrieval.status.bind(deliveryRetrieval)
  t.after(() => { deliveryRetrieval.status = retrievalStatus })
  const isDeliverySource = source => source?.kind === 'prompt-tool' && source.moduleId === 'alice' && source.ruleId === changeSource.ruleId
  const deliveryEvents = () => fresh.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && isDeliverySource(event.data.source))
  const { MEMORY_CONTEXT_SERVICE } = await import('../../src/engine/service-names.ts')
  const deliveryService = root.get(MEMORY_CONTEXT_SERVICE)
  const deliveredAt = () => deliveryService.status('alice', fresh.agent).deliveredAt
  assert.equal(deliveredAt(), null)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'deliver identity snapshot' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  const snapshot = fresh.agent.session.snapshotEvents().findLast(event => event.type === 'user/message'
    && event.data.source.kind === 'runtime-context' && event.data.source.sections?.some(section => section.text.includes('FIXED CONTEXT')))
  assert.ok(snapshot)
  assert.equal(deliveredAt(), new Date(snapshot.time).toISOString())
  learningRuntime.replace(changeRules)
  for (const text of ['first identity delivery', 'same identity delivery', 'another unchanged identity delivery']) {
    if (text === 'another unchanged identity delivery') deliveryRetrieval.status = (agent, id) => ({ ...retrievalStatus(agent, id), observedAt: '2099-01-01T00:00:00.000Z', files: 999, sessions: 888, events: 777 })
    fresh.agent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'next-turn', true)
    await fresh.agent.whenIdle()
    assert.equal(deliveryEvents().length, 1, '相同上下文不新增来源消息')
    const delivered = deliveryEvents()[0].data
    assertNotice(delivered.source, { moduleId: 'alice', ruleId: changeSource.ruleId })
    assert.equal('sessionId' in delivered.source.memoryDelivery, false)
    assert.equal(delivered.content[0].text.includes(fresh.agent.session.id), false)
    assert.match(delivered.content[0].text, /Keep answers concise/, '确认的核心偏好进入真实接纳消息')
    assert.match(delivered.content[0].text, /moduleId.*alice/, '正文给出工具所需的来源模块 ID')
    const received = primaryRequests.at(-1).find(message => isDeliverySource(message.source))
    assert.ok(received, '真实模型请求包含当前规则投递的消息')
    assert.deepEqual(received.content, delivered.content, '模型收到与已接纳消息相同的正文')
  }
  assert.equal(await deliveryService.renderChanges('alice', fresh.agent, signal, '', changeSource), null, '可见上下文不重复投递')
  const advanceDelivery = async text => {
    fresh.agent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'next-turn', true)
    await fresh.agent.whenIdle()
    return deliveryEvents().at(-1).data
  }
  learningRuntime.replace(selfRules('FIXED {{name}}', { variablesEnabled: false, variables: { name: 'dynamic' } }))
  const edited = await advanceDelivery('apply fixed persona')
  assert.match(edited.content[0].text, /FIXED \{\{name\}\}/)
  assert.ok(edited.content[0].text.indexOf('moduleId') > edited.content[0].text.indexOf('FIXED'))
  assert.equal(edited.content[0].text.includes(fresh.agent.session.id), false)
  assert.deepEqual(primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))?.content, edited.content)
  const editedCount = deliveryEvents().length
  await advanceDelivery('same fixed persona')
  assert.equal(deliveryEvents().length, editedCount, '未变化的固定人设不重复投递')
  learningRuntime.replace(selfRules(stageTemplate))
  const dynamic = await advanceDelivery('apply session template')
  assert.match(dynamic.content[0].text, /PROOF/)
  const moduleBeforePressure = loadModuleDefinition(dir)
  commitModuleDefinition(moduleBeforePressure, 'id: alice\nmodules: []\nrules: []\nmoduleConfigs:\n  memory-maintenance:\n    pressureThresholds: [0.5, 0.7, 0.9]\n')
  let measuredTokens = 1
  root.provide('tokenMeter', { measure: () => ({ totalTokens: measuredTokens }) })
  const requestHeader = fresh.agent.session.requestHeader.bind(fresh.agent.session)
  const requestContext = fresh.agent.session.requestContext.bind(fresh.agent.session)
  fresh.agent.session.requestHeader = () => ({ config: { provider: 'fixture', model: 'normal' } })
  fresh.agent.session.requestContext = () => ({ provider: 'fixture', model: 'normal', contextWindow: 100 })
  try {
    const beforePressure = deliveryEvents().length
    const normalSelf = await deliveryService.render('alice', fresh.agent, signal)
    assert.equal(normalSelf.includes(fresh.agent.session.id), false)
    for (const [tokens, level] of [[95, 'urgent'], [NaN, 'unknown'], [65, 'organize'], [80, 'persist'], [1, 'normal']]) {
      measuredTokens = tokens
      const pressure = deliveryService.status('alice', fresh.agent).pressure
      assert.equal(pressure.level ?? pressure.state, level)
      assert.equal(await deliveryService.render('alice', fresh.agent, signal), normalSelf, '水位不改变完整上下文')
      await advanceDelivery(`pressure ${level}`)
      assert.equal(deliveryEvents().length, beforePressure, '水位变化与恢复均不主动投递')
    }
  } finally {
    fresh.agent.session.requestHeader = requestHeader
    fresh.agent.session.requestContext = requestContext
    commitModuleDefinition(loadModuleDefinition(dir), moduleBeforePressure.text)
  }
  const startUpdates = deliveryEvents().length
  for (const [index, stage] of ['DELTA A', 'DELTA B', 'DELTA A', null].entries()) {
    await changeStage(stage)
    const changed = await advanceDelivery('transition ' + index)
    assert.equal(deliveryEvents().length, startUpdates + index + 1)
    assert.doesNotMatch(changed.content[0].text, /Keep answers concise/)
    if (stage) assert.ok(changed.content[0].text.includes(stage))
    else assert.doesNotMatch(changed.content[0].text, /DELTA A|DELTA B/)
    const delivered = deliveryEvents().at(-1).data
    const received = primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))
    assert.deepEqual(received?.content, delivered.content, '每次差量实际模型请求与接纳正文一致')
  }
  const independent = fresh.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
    && event.data.source.kind === 'prompt-tool' && event.data.source.moduleId === 'alice' && event.data.source.ruleId === 'second-rule')
  assert.equal(independent.length, 1, '同模块不同规则的同名动作独立去重')
  assertNotice(independent[0].data.source, { moduleId: 'alice', ruleId: 'second-rule' })
  assert.match(independent[0].data.content[0].text, /INDEPENDENT CONTEXT/)
  assert.doesNotMatch(independent[0].data.content[0].text, /Keep answers concise/, '默认不注入学习')
  const [originalUpdate, middleUpdate] = deliveryEvents().slice(startUpdates)
  assert.equal(originalUpdate.data.source.memoryDelivery.form, 'update')
  for (const target of ['middle-update', 'baseline-body', 'wrong-predecessor']) {
    const replaced = target === 'middle-update' ? middleUpdate : deliveryEvents().at(-1)
    const replacement = target === 'wrong-predecessor'
      ? createUserMessage({ source: { ...replaced.data.source, memoryDelivery: { ...replaced.data.source.memoryDelivery, form: 'update', previous: '0'.repeat(64) } }, content: replaced.data.content })
      : createUserMessage({ source: replaced.data.source, content: [{ type: 'text', text: 'replacement retains source but not delivery body' }] })
    fresh.agent.session.append('user/message', replacement, {
      surfaceOp: { op: 'replace', startSeq: replaced.seq, endSeq: replaced.seq }, sourceEventSeqs: [replaced.seq],
    })
    const before = deliveryEvents().length
    fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: `recover ${target}` }], source: { kind: 'user' } }), 'next-turn', true)
    await fresh.agent.whenIdle()
    assert.equal(deliveryEvents().length, before + 1, '移出链中段或改写基线正文后补一份当前基线')
    const recovered = deliveryEvents().at(-1).data
    assert.equal(recovered.source.memoryDelivery.form, 'baseline')
    assert.match(recovered.content[0].text, /Keep answers concise/)
    assert.deepEqual(primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))?.content, recovered.content, '恢复基线进入下一次真实模型请求')
  }
  const priorSession = fresh.agent.session
  learningRuntime.dispose()
  await fresh.dispose()
  fresh = await root.agents.resume({ resumeSessionId: priorSession.id, agentOptions: { provider: 'fixture', model: 'normal' } })
  handles.push(fresh)
  assert.notEqual(fresh.agent.session, priorSession, '真实工厂从日志重建Session对象')
  assert.equal(await deliveryService.renderChanges('alice', fresh.agent, signal, '', changeSource), null, '重建后从真实可见接纳链恢复，不依赖进程缓存')
  learningRuntime = createRuleRuntime(fresh.agent.ctx, { agent: fresh.agent, variableStore, warnOnce: message => { throw new Error(message) } })
  learningRuntime.replace(learningRules)

  assert.equal(evidenceLoads, beforeDeliveryReads, '上下文投递与重放均不读取来源会话')

  const metadata = { topic: '修复计划', tags: ['构建', '刷新'], details: { retries: 2, urgent: false } }
  await send('排查构建失败')
  const planning = await lookup({ resource: 'record', action: 'append', type: 'build.plan', data: metadata, text: '检查构建缓存' }, 'write_data')
  const plan = await lookup({ action: 'detail', targetId: planning.reference.entryId })
  assert.deepEqual(plan.entry.data, metadata)
  assert.equal(plan.entry.type, 'build.plan')
  const refs = [entry.id, planning.reference.entryId]
  for (const text of ['核对日志', '重跑构建']) refs.push((await lookup({ action: 'append', type: 'build.step', text }, 'write_data')).reference.entryId)
  const publication = { expectedRevision: owner.status(dir).revision, text: 'Authoritative project decision in detail.', refs }
  const consolidate = async (request, expectError = false) => {
    const result = await runLookup({ action: 'consolidate', ...request }, 'write_data')
    assert.equal(result.isError, expectError, JSON.stringify(result))
    return expectError ? result : result.value.publication
  }
  const callsBeforePublication = modelCalls
  const loadsBeforeStatus = evidenceLoads
  const statusResult = await runLookup({ action: 'status' }, 'read_data')
  assert.equal(statusResult.isError, false, JSON.stringify(statusResult))
  assert.equal(evidenceLoads, loadsBeforeStatus, '查询记忆状态不打开历史会话')
  assert.equal(statusResult.value.knowledge.binding, undefined, '默认状态不向模型发送整份绑定')
  assert.equal(statusResult.value.recording.persisted, 4)
  const pending = (options = {}, from = agent) => lookup({ action: 'pending', ...options }, 'read_data', from)
  const page = await pending({ limit: 2 })
  assert.equal(page.total, 4)
  assert.deepEqual(await pending({ limit: 2 }, null), page)
  assert.equal(page.entries.length, 2)
  assert.equal(page.revision, publication.expectedRevision)
  const more = await pending({ limit: 2, cursor: page.nextCursor })
  assert.equal(more.nextCursor, undefined)
  const listed = [...page.entries, ...more.entries]
  assert.deepEqual(listed.map(row => row.entryId), publication.refs)
  assert.equal(listed.find(row => row.entryId === first.value.reference.entryId).summary, 'project decision')
  assert.deepEqual(listed.find(row => row.entryId === planning.reference.entryId).data, metadata)
  assert.equal(evidenceLoads, loadsBeforeStatus, '待整理清单不打开历史会话')
  for (const options of [{ limit: 0 }, { limit: 51 }, { cursor: page.nextCursor }, { refs: [] }]) {
    assert.equal((await runLookup({ action: 'pending', ...options }, 'read_data')).isError, true)
  }
  assert.equal(statusResult.value.assistedConsolidation?.state, 'idle')
  assert.equal(statusResult.value.assistedConsolidation.budget.attempts.length, 0)
  assert.equal(owner.status(dir).revision, statusResult.value.knowledge.revision, '工具结果不改变生成前整理依赖版本')
  const oldPublication = { ...publication, refs: [publication.refs[0]], text: 'Previous authoritative decision.' }
  const firstBatch = await consolidate(oldPublication)
  assert.equal(firstBatch.state, 'published')
  assert.equal(firstBatch.processed, 1)
  assert.equal(firstBatch.remaining, 3)
  assert.equal((await runLookup({ action: 'pending', limit: 2, cursor: page.nextCursor }, 'read_data')).isError, true)
  assert.equal((await consolidate(oldPublication)).processed, 0, '重复回执不重复计入进度')
  publication.expectedRevision = firstBatch.revision
  const missed = await consolidate({ ...oldPublication, expectedRevision: publication.expectedRevision })
  assert.equal(missed.state, 'no-work')
  assert.equal(missed.remaining, 3)
  failPublication = true
  const failedPublication = await consolidate(publication)
  assert.equal(failedPublication.state, 'candidate')
  assert.equal((await pending()).total, 3)
  assert.equal((await lookup({ action: 'recall', query: oldPublication.text })).total, 1)
  evidenceObservation = () => { throw new Error('fixture unavailable history') }
  const retried = (await lookup({ action: 'consolidate', ...publication }, 'write_data', fresh.agent)).publication
  assert.equal(retried.state, 'published')
  assert.equal(retried.candidateId, failedPublication.candidateId, '跨会话重试复用原候选')
  const adopted = await learn({
    text: '构建时保留日志', layer: 'build.policy', ref: planning.reference.entryId, refs,
    assessment: { decision: 'adopt', reason: '保留复现路径', unresolved: false, counterRefs: [] },
  })
  assert.equal(adopted.state, 'adopted')
  assert.ok((await self()).includes(adopted.text))
  assert.equal(evidenceLoads, loadsBeforeStatus, '整理和学习不读取原文')
  assert.equal(modelCalls, callsBeforePublication)
  evidenceObservation = undefined
  const publicationHit = (await lookup({ action: 'recall', query: publication.text })).entries[0]
  assert.equal(publicationHit.type, 'publication')
  const publicationDetail = await lookup({ action: 'detail', targetId: publicationHit.id })
  assert.equal((await lookup({ reference: publicationDetail.reference }, 'open_reference')).content, publication.text)
  const legacyPublication = { ...publicationDetail.reference, path: 'publication-' + publicationDetail.reference.sourceId + '.md', scope: 'general' }
  assert.deepEqual((await lookup({ reference: legacyPublication }, 'open_reference')).reference, publicationDetail.reference)
  await manage({ action: 'disable' })
  assert.ok((await self()).includes(adopted.text))
  assert.equal((await lookup({ action: 'recall', query: publication.text }, 'read_data', fresh.agent)).entries[0].id, publicationHit.id)
  await manage({ action: 'enable' })
  const replayed = await consolidate(publication)
  assert.equal(replayed.candidateId, retried.candidateId)
  assert.equal(replayed.processed, 0)
  const path = 'data/.memory/publication-' + publicationDetail.reference.sourceId + '.md'
  assert.equal((await runLookup({ resource: 'file', path }, 'read_data')).isError, true)
  const revision = { layer: adopted.layer, ref: planning.reference.entryId, previous: adopted.id, text: '构建时归档日志', assessment: { decision: 'adopt' } }
  assert.equal((await propose({ ...revision, expectedRevision: firstBatch.revision })).isError, true)
  const replacement = await learn(revision)
  const revisedContext = await self()
  assert.ok(revisedContext.includes(replacement.text))
  assert.ok(!revisedContext.includes(adopted.text))
  assert.equal((await lookup({ action: 'recall', query: adopted.text })).total, 0)
  assert.deepEqual((await lookup({ action: 'recall', query: revision.text })).entries.map(row => row.id), [replacement.id])
  await manage({ action: 'learning-withdraw', learningId: adopted.id })
  assert.ok(!(await self()).includes(replacement.text))
  assert.equal((await lookup({ action: 'recall', query: revision.text })).total, 0)
  assert.equal((await lookup({ action: 'recall', query: adopted.text })).total, 0)

  const handoffTool = (id, args) => runLookup(args, 'write_data', agent, id)
  const shelved = await handoffTool('handoff-open', { action: 'append', type: 'build.todo', pending: true, text: '刷新验证仍待运行' })
  const handoff = await handoffTool('handoff-container', { action: 'append', type: 'build.handoff', handoff: true, text: '交接：下一步核对刷新日志', ref: 'logs/refresh.log' })
  assert.equal(shelved.isError, false, JSON.stringify(shelved))
  assert.equal(handoff.isError, false, JSON.stringify(handoff))
  assert.equal(deliveryService.readValue('alice', 'memory.open', agent, signal), '1')
  const privateMemory = /刷新验证仍待运行|交接：下一步核对刷新日志|logs\/refresh\.log/
  assert.doesNotMatch(await self(), privateMemory, '上下文 不投递普通记忆')
  const receiver = await root.agents.create({ sessionId: 'handoff-receiver', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: home } })
  handles.push(receiver)
  const receiverRules = createRuleRuntime(receiver.agent.ctx, { agent: receiver.agent, memoryReminder: deliveryService.reminder })
  t.after(() => receiverRules.dispose())
  receiverRules.replace(changeRules)
  const receive = async text => {
    receiver.agent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'next-turn', true)
    await receiver.agent.whenIdle()
    return primaryRequests.at(-1).filter(message => isDeliverySource(message.source)).map(message => message.content[0].text)
  }
  const baseline = await receive('resume work')
  assert.equal(baseline.length, 1)
  assert.doesNotMatch(baseline[0], privateMemory)
  assert.ok(!baseline[0].includes(handoff.value.reference.entryId) && !baseline[0].includes(shelved.value.reference.entryId))
  assert.deepEqual(await receive('continue work'), baseline, '未查询时不自动追加交接')
  receiverRules.replace([{ moduleId: 'alice', rules: compileRules([{
    id: 'pending-rule', if: { memory: { pending: true } },
    then: [{ id: 'remind', kind: 'inject-text', config: { layer: 'pre-step', dedupe: 'none', text: 'check pending' } }],
  }], { moduleId: 'alice' }) }])
  const reminders = () => receiver.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.memoryReminder)
  await receive('inspect open tasks')
  assert.equal(reminders().length, 1)
  assertNotice(reminders()[0].data.source, { moduleId: 'alice', ruleId: 'pending-rule' })
  await receive('same pending items')
  assert.equal(reminders().length, 1, '未结集合不变时不重复提醒')
  mkdirSync(join(home, 'other-project'))
  const otherProject = await root.agents.create({ sessionId: 'other-project', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: join(home, 'other-project') } })
  handles.push(otherProject)
  otherProject.agent.send(createUserMessage({ content: [{ type: 'text', text: 'new workspace' }], source: { kind: 'user' } }), 'next-turn', true)
  await otherProject.agent.whenIdle()
  const startCount = Number(overview(otherProject.agent.session.id).value)
  assert.equal(overview(agent.session.id).value, String(startCount))
  const pendingChanges = []
  const unsubscribeOverview = activities.subscribe(agent.session.id, event => pendingChanges.push(event.items.find(item => item.producerId === 'memory-overview')?.value))
  const crossRecord = await lookup({ action: 'append', type: 'fact', text: 'second project fact' }, 'write_data', otherProject.agent)
  assert.equal(pendingChanges.at(-1), String(startCount + 1))
  assert.equal(overview(otherProject.agent.session.id).value, String(startCount + 1))
  assert.deepEqual(overview(otherProject.agent.session.id).navigate, { kind: 'memory-organize', moduleId: 'alice' })
  assert.deepEqual((await lookup({ action: 'recall', query: 'Keep answers concise' }, 'read_data', otherProject.agent)).entries.map(row => row.id), [learned.id])
  const crossRefs = [crossRecord.reference.entryId, handoff.value.reference.entryId]
  const shared = await lookup({ action: 'consolidate', refs: crossRefs, text: '跨项目整理验证', expectedRevision: owner.status(dir).revision }, 'write_data', otherProject.agent)
  assert.equal(shared.publication.state, 'published')
  assert.equal(pendingChanges.at(-1), String(startCount - 1))
  unsubscribeOverview()
  assert.equal((await lookup({ action: 'recall', query: '跨项目整理验证' })).entries[0].id, shared.publication.candidateId)
  t.after(retrieval.mount(otherProject.agent.ctx, { paths: [], sessions: [] }, { agent: otherProject.agent, moduleId: 'alice', sourceModuleDir: dir }))
  assert.deepEqual((await lookup({ query: 'PUBLIC ASSISTANT MARKER' }, 'search_sources', otherProject.agent)).hits, [])
  const crossDetail = await lookup({ action: 'detail', targetId: handoff.value.reference.entryId }, 'read_data', otherProject.agent)
  assert.ok((await lookup({ reference: crossDetail.reference }, 'open_reference', otherProject.agent)).content)
  const resumed = await lookup({ action: 'resume' }, 'read_data', fresh.agent)
  assert.ok(Buffer.byteLength(JSON.stringify(resumed)) <= 1024)
  assert.ok(resumed.entries.some(row => row.id === handoff.value.reference.entryId))
  assert.deepEqual((await lookup({ action: 'resume' }, 'read_data', otherProject.agent)).entries, resumed.entries)
  const otherRules = createRuleRuntime(otherProject.agent.ctx, { agent: otherProject.agent })
  t.after(() => otherRules.dispose())
  otherRules.replace([{ moduleId: 'alice', rules: compileRules([{ id: 'self', then: [{ id: 'self', kind: 'inject-text', config: { layer: 'runtime-context', strategy: 'placeholder', fill: 'memory-context' } }] }], { moduleId: 'alice' }) }])
  const otherContext = { agent: otherProject.agent, scope: scopeOf(otherProject.agent.ctx), signal }
  const otherTools = ToolStep.capture(otherProject.agent.ctx.tools, otherProject.agent)
  assert.doesNotMatch(JSON.stringify(await otherProject.agent.ctx.systemPrompt.assemble({ ...otherContext, toolStep: otherTools })), /刷新验证仍待运行|交接：下一步核对刷新日志/, '未主动查询时，另一会话的上下文不自动注入交接')
  assert.doesNotMatch((await deliveryService.renderChanges('alice', otherProject.agent, signal)).text, /刷新验证仍待运行|交接：下一步核对刷新日志/)
  learningRuntime.replace(changeRules)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'open task baseline' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  const openBody = deliveryEvents().map(event => event.data.content.map(part => part.text).join('')).join('\n')
  assert.doesNotMatch(openBody, privateMemory)
  const beforeClose = deliveryEvents().length
  await send('confirm resolution')
  const closed = await handoffTool('handoff-close', { action: 'close', targetId: shelved.value.reference.entryId, outcome: 'completed', reason: '验证已经完成' })
  assert.equal(closed.isError, false, JSON.stringify(closed))
  assert.equal(deliveryService.readValue('alice', 'memory.open', agent, signal), '0')
  const repeatClose = { action: 'close', targetId: shelved.value.reference.entryId, outcome: 'completed', reason: '重复确认' }
  const replay = await handoffTool('close-replay', repeatClose)
  assert.equal(replay.isError, false, JSON.stringify(replay))
  assert.equal(replay.value.appended, false)
  await receive('no more open tasks')
  assert.equal(reminders().length, 1)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'closed task transition' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  assert.equal(deliveryEvents().length, beforeClose, '未投递事项收口不产生通知')
  assert.deepEqual(primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))?.content, deliveryEvents().at(-1).data.content)
  learningRuntime.replace(learningRules)
  assert.doesNotMatch(await self(), /刷新验证仍待运行/, '已收口事项不能在新会话重新打开')
  await manage({ action: 'disable' })
  assert.doesNotMatch(await self(), /交接：下一步核对刷新日志/, '暂停不改变交接按需读取的方式')
  const resumePaused = () => lookup({ action: 'resume' }, 'read_data', otherProject.agent)
  assert.ok((await resumePaused()).entries.some(row => row.id === handoff.value.reference.entryId))
  await manage({ action: 'enable' })
  await send('排查刷新失败')
  const { deriveMemoryContextParts, renderMemoryContext } = await import('../../src/host/memory-context.ts')
  const budgeted = renderMemoryContext(deriveMemoryContextParts(dir, fresh.agent, 4096, [
    { id: 'oversize', text: '学'.repeat(1500) }, { id: 'next', text: '保留短条目' },
  ]))
  assert.ok(Buffer.byteLength(budgeted) <= 4096)
  assert.doesNotMatch(budgeted, /学{2,}/)
  assert.match(budgeted, /保留短条目/)
  const auxiliaryRules = createRuleRuntime(agent.ctx, { agent })
  t.after(() => auxiliaryRules.dispose())
  auxiliaryRules.replace([{ moduleId: 'alice', rules: compileRules([{ id: 'ordinary-stream-actions', then: [
    { id: 'replace', kind: 'stream-output', mode: 'replace', text: 'ordinary replacement' },
    { id: 'retry', kind: 'request-retry', text: 'ordinary retry' },
  ] }]) }])
  const dedicated = { model: { provider: 'dedicated', model: 'organizer' }, reasoningEffort: 'off' }
  let preference = dedicated
  const followShared = root.auxiliaryModel.registerPreference('module-auxiliary', () => preference)
  const assistTool = action => runLookup({ action }, action === 'assist' ? 'write_data' : 'read_data')
  const assistedItems = (sessionId = agent.session.id) => activities.snapshot(sessionId).items.filter(item => item.producerId === 'memory-assisted')
  const backlogItem = sessionId => assistedItems(sessionId).find(item => item.state === 'backlog')
  const assistedItem = () => assistedItems().find(item => item.state !== 'backlog')
  const waitFor = (check, options) => t.waitFor(check, { interval: 5, ...options })
  const assistedStates = new Set()
  const prompts = createRuleRuntime(agent.ctx, { agent })
  t.after(() => prompts.dispose())
  const promptRule = (text, id = 'prompt') => ({ id, then: [{ id: 'body', kind: 'auxiliary-prompt', task: 'memory-organize', text }] })
  const manualText = 'fixture-only system\n{{literal}}'
  const setPrompts = (...rules) => prompts.replace([
    { moduleId: 'other', rules: compileRules([promptRule('other prompt')]) },
    { moduleId: 'alice', rules: compileRules(rules) },
  ])
  setPrompts({ ...promptRule(manualText), enabled: false })
  assert.equal((await assistTool('assist')).isError, true, '停用时不能借用其他模块的提示词')
  setPrompts(promptRule(manualText), promptRule('conflicting', 'duplicate'))
  assert.equal((await assistTool('assist')).isError, true, '正文冲突不能由挂载顺序决定')
  assert.equal(auxiliary.length, 0)
  setPrompts(promptRule(manualText))
  let sawBacklog = false
  t.after(activities.subscribe(agent.session.id, event => {
    for (const item of event.items) if (item.producerId === 'memory-assisted') assistedStates.add(item.status)
    sawBacklog ||= event.items.some(item => item.producerId === 'memory-assisted' && item.state === 'backlog')
  }))
  releaseTestRetrieval()
  const writer = { agent, moduleId: 'alice', sourceModuleDir: dir }
  const releaseIndex = deliveryRetrieval.mount(agent.ctx, { paths: [], sessions: [] }, writer)
  const maintenanceConfig = { enabled: true, audience: 'all', wake: false, budgetBytes: 4096, intervalMs: 60000 }
  const stopWriter = maintenance.mount(agent.ctx, maintenanceConfig, writer)
  const stopOther = maintenance.mount(fresh.agent.ctx, maintenanceConfig, { ...writer, agent: fresh.agent })
  const maintenanceOf = target => activities.snapshot(target.session.id).items.find(item => item.producerId === 'memory-maintenance')
  const resolved = await agent.runMaintenance(async () => {
    const result = await handoffTool('record-result', { action: 'append', type: 'build.result', data: metadata, text: '刷新因缓存键冲突失败，已通过隔离缓存键解决' })
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal((await assistTool('assist')).isError, false)
    await waitFor(() => assert.equal(assistedItem()?.state, 'candidate'))
    assert.equal(maintenanceOf(agent)?.status, 'waiting')
    return result
  })
  let assisted
  for (let tries = 0; tries < 200; tries++) {
    assisted = (await assistTool('status')).value.assistedConsolidation
    if (!['preparing', 'generating', 'candidate'].includes(assisted.state) && assisted.budget.attempts.every(row => row.state !== 'reserved')) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(assisted.state, 'published', JSON.stringify(assisted))
  await waitFor(() => assert.equal(maintenanceOf(agent)?.status, 'done', '同轮辅助发布占用会话后，索引仍须完成刷新'))
  const { checks } = (await lookup({ action: 'check' }, 'read_data')).observation
  for (const name of ['index', 'maintenance']) {
    const check = checks.find(item => item.name === name)
    assert.equal(check.state, 'ready')
    assert.ok(check.observedAt)
  }
  assert.equal(maintenanceOf(fresh.agent)?.state, 'idle')
  stopOther()
  stopWriter()
  releaseIndex()
  assert.equal(assistedItem()?.status, 'done')
  assert.equal(assistedItem().navigate.moduleId, 'alice')
  assert.equal(assistedItem().details.usage.tokens, 23)
  assert.ok(assistedItem().details.usage.durationMs >= 0)
  assert.ok(assistedStates.has('running'))
  assert.deepEqual(assistedItems(commandAgent.session.id), [])
  assert.equal(overview(commandAgent.session.id).value, '0')
  assert.equal(assistedItem().state, 'published')
  assert.equal(auxiliary.length, 1)
  assert.equal(auxiliary[0].sessionId, agent.session.id)
  assert.equal(auxiliary[0].purpose, 'memory-organize')
  assert.equal(auxiliary[0].system, manualText, '手动整理仅使用当前模块的规则原文')
  assert.equal(assisted.inputTokens, Math.ceil(Buffer.byteLength(manualText + auxiliary[0].messages[0].content[0].text) / 2))
  assert.equal(auxiliary[0].maxTokens, 1024)
  assert.deepEqual(auxiliary[0].tools, [])
  const organized = JSON.parse(auxiliary[0].messages[0].content[0].text)
  const resultMaterial = organized.materials.find(row => row.ref === resolved.value.reference.entryId)
  assert.equal(resultMaterial?.record?.text, '刷新因缓存键冲突失败，已通过隔离缓存键解决', '完整已记录结果必须交给辅助模型，不能只交原请求便标已处理')
  assert.equal(resultMaterial.record.by, agent.session.id)
  assert.deepEqual(resultMaterial.record.data, metadata)
  assert.equal(resultMaterial.material, undefined)
  assert.equal(resultMaterial.record.origin, undefined)
  assert.doesNotMatch(JSON.stringify(organized), /排查刷新失败/)
  assert.equal(owner.records(dir).find(row => row.entryId === resultMaterial.ref).pending, false)
  assert.equal(assisted.budget.attempts[0].tokens, 23, '结算包含缓存读写输入')
  assert.equal(assisted.budget.attempts[0].estimated, false)
  assert.equal(owner.recording(dir).pending, 0)
  await assistTool('assist')
  await waitFor(async () => assert.equal((await assistTool('status')).value.assistedConsolidation.state, 'no-work'), { timeout: 5000 })
  assert.equal(auxiliary.length, 1, '没有新增材料不重复整理')
  assert.equal((await call('same-root-more-material')).isError, false)
  await assistTool('assist')
  await waitFor(async () => assert.equal((await assistTool('status')).value.assistedConsolidation.state, 'deferred'), { timeout: 5000 })
  assert.equal(backlogItem(), undefined, '同回合重复请求不产生积压提醒')
  assert.equal(auxiliary.length, 1, '同根用户回合新增条目也不获得第二次辅助额度')
  const originalCancel = agent.cancel, originalCancelDescriptor = Object.getOwnPropertyDescriptor(agent, 'cancel')
  heldAuxiliary = true
  await send('new round for interruption')
  await assistTool('assist')
  for (let tries = 0; tries < 200 && auxiliary.length < 2; tries++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(auxiliary.length, 2)
  assert.equal(backlogItem(), undefined, '整理进行时不重复展示积压提醒')
  const cancelledWrapper = agent.cancel
  assert.notEqual(cancelledWrapper, originalCancel)
  assert.equal(agent.status, 'idle')
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  for (let tries = 0; tries < 200; tries++) {
    assisted = (await assistTool('status')).value.assistedConsolidation
    if (assisted.budget.attempts.at(-1)?.state === 'cancelled') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(assisted.state, 'cancelled', JSON.stringify(assisted))
  assert.equal(assistedItem().status, 'canceled')
  assert.equal(backlogItem(), undefined, '取消后不产生积压提醒')
  assert.equal(assisted.budget.attempts.at(-1).estimated, true, '取消或缺usage保留预留')
  assert.equal(agent.cancel, originalCancel)
  assert.deepEqual(Object.getOwnPropertyDescriptor(agent, 'cancel'), originalCancelDescriptor)
  assert.ok(owner.recording(dir).pending > 0)
  await send('new round for input priority')
  await assistTool('assist')
  for (let tries = 0; tries < 200 && auxiliary.length < 3; tries++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(auxiliary.length, 3)
  cancelledWrapper.call(agent, { kind: 'user' }, { keepInbox: true })
  assert.equal(auxiliary[2].signal.aborted, false, '已卸载旧wrapper不取消新请求')
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'unrelated automatic context' }], source: { kind: 'runtime-context' } }), { surfaceOp: 'append' })
  assert.equal(auxiliary[2].signal.aborted, false, '自动上下文不取消辅助流')
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'new input while auxiliary still held' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(auxiliary[2].signal.aborted, true, '真实根输入立即取消')
  assert.ok(agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.content?.some(block => block.text === 'new input while auxiliary still held')))
  for (let tries = 0; tries < 200; tries++) {
    assisted = (await assistTool('status')).value.assistedConsolidation
    if (assisted.budget.attempts.at(-1)?.state === 'cancelled') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  heldAuxiliary = false; omitUsage = true
  assert.equal((await call('another-pending-record')).isError, false)
  const moduleBeforePartial = loadModuleDefinition(dir)
  const smallBatch = 'moduleConfigs:\n  memory-maintenance:\n    assistedInputTarget: 1\n'
  commitModuleDefinition(moduleBeforePartial, moduleBeforePartial.text + smallBatch)
  try {
    await assistTool('assist')
    await waitFor(async () => {
      assisted = (await assistTool('status')).value.assistedConsolidation
      assert.equal(assisted.state, 'published')
      assert.equal(assisted.budget.attempts.at(-1)?.state, 'published')
    })
  } finally {
    commitModuleDefinition(loadModuleDefinition(dir), moduleBeforePartial.text)
  }
  assert.ok(assisted.omitted.length > 0)
  assert.equal(assistedItem()?.status, 'done')
  assert.equal(sawBacklog, false, '手动单批有进展时不显示积压提醒')
  assert.equal(assisted.budget.attempts.at(-1).estimated, true)
  assert.ok(assisted.budget.attempts.at(-1).tokens >= 1024)
  const remaining = owner.records(dir).filter(row => row.pending).map(row => row.entryId)
  assert.deepEqual(remaining, assisted.omitted)
  assert.equal((await consolidate({ expectedRevision: owner.status(dir).revision, text: 'Manually organized remaining material.', refs: remaining })).state, 'published')
  assert.equal(backlogItem(), undefined)
  assert.equal(assistedItem()?.status, 'done')
  await assistTool('assist')
  await waitFor(async () => assert.equal((await assistTool('status')).value.assistedConsolidation.state, 'no-work'))
  assert.equal(backlogItem(), undefined, '无新增材料时保持清除')
  await owner.dispose()
  owner = await openMemoryKnowledge(facility, loadKnowledgeSession)
  assert.equal((await assistTool('status')).value.assistedConsolidation.budget.attempts.length, 4, '恢复不重置根会话预算')
  auxiliaryRules.dispose()
  const context = { agent, scope: scopeOf(agent.ctx), signal }
  const toolStep = ToolStep.capture(root.tools, agent)
  await root.systemPrompt.assemble({ ...context, toolStep })
  const taskInput = 'Always check task evidence before reporting.'
  const delegate = async (name, parent = agent) => {
    const spawned = (await root.tools.execute({ agent: parent, scope: scopeOf(parent.ctx), signal, toolStep: ToolStep.capture(root.tools, parent),
      calls: [{ type: 'tool-call', id: 'delegate-' + name, name: 'subagent', arguments: JSON.stringify({ name, description: 'record fixture', prompt: taskInput }) }] })).results[0].result
    assert.equal(spawned.isError, false, JSON.stringify(spawned))
    const id = root.sessionProjections.getProjections(parent.session).values.subagentCatalog.find(entry => entry.name === name).id
    const worker = root.agents.get(id)
    t.after(retrieval.mount(worker.ctx, { paths: [], sessions: [] }, { agent: worker, moduleId: 'alice', sourceModuleDir: dir }))
    return worker
  }
  const child = await delegate('recorder')
  const beforeBudget = loadModuleDefinition(dir)
  commitModuleDefinition(beforeBudget, beforeBudget.text + 'capabilities:\n  - use: plugin.memory-maintenance\n    audience: subagent\n    with: { budgetBytes: 1024 }\n')
  try {
    const body = '字'.repeat(500)
    assert.ok(deliveryService.render('alice', agent, signal, body).includes(body))
    assert.throws(() => deliveryService.render('alice', child, signal, body), /预算/)
  } finally {
    commitModuleDefinition(loadModuleDefinition(dir), beforeBudget.text)
  }
  const childId = child.session.id
  const childResult = await runLookup({ action: 'append', type: 'fact', text: 'task experience' }, 'write_data', child)
  assert.equal(childResult.isError, false, JSON.stringify(childResult))
  assert.equal(childResult.value.reference.sessionId, childId)
  const delegatedSearch = await lookup({ query: taskInput }, 'search_sources', child)
  assert.ok(delegatedSearch.hits.some(hit => hit.reference.sessionId === childId && hit.reference.seqs.includes(childResult.value.reference.seq)), '子任务真实委派输入仍可检索，当前回合过滤仅针对助手和工具输出')
  const childLearning = (await lookup({ action: 'learn', text: 'delegate claims user preference', layer: 'expression', ref: childResult.value.reference.entryId, expectedRevision: owner.status(dir).revision }, 'write_data', child)).learning
  assert.equal(childLearning.state, 'candidate')
  const rootInput = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source?.kind === 'user')
  assert.equal(childResult.value.reference.rootSessionId, agent.session.id)
  assert.equal(childResult.value.reference.rootMessageId, rootInput.data.id)
  const childRules = createRuleRuntime(child.ctx, { agent: child })
  t.after(() => childRules.dispose())
  childRules.replace([{ moduleId: 'alice', rules: compileRules([promptRule(manualText)]) }])
  const childAssist = await runLookup({ action: 'assist' }, 'write_data', child)
  assert.equal(childAssist.isError, false, JSON.stringify(childAssist))
  await waitFor(async () => assert.equal((await lookup({ action: 'status' }, 'read_data', child)).assistedConsolidation.state, 'deferred'), { timeout: 5000 })
  assert.equal(backlogItem(childId), undefined)
  assert.equal(auxiliary.length, 4, '子代理共享根回合已消费额度，不能委派绕过')
  const childBudget = (await lookup({ action: 'status' }, 'read_data', child)).assistedConsolidation.budget
  assert.ok(childBudget.attempts.length && childBudget.attempts.every(row => row.state === undefined && row.reason === undefined), '共享预算不公开其他会话的任务状态或失败原因')
  assert.equal(backlogItem(), undefined, '子任务重复请求不会给根会话增加提醒')
  const lateEntry = await call('after-dispatch-on-same-source')
  const lateEntryQuery = { action: 'detail', targetId: lateEntry.value.reference.entryId }
  assert.ok((await pending()).entries.some(row => row.entryId === lateEntryQuery.targetId))
  assert.ok((await pending({}, child)).entries.some(row => row.entryId === lateEntryQuery.targetId))
  await send('later private parent input')
  heldAuxiliary = true
  const stopMaterial = await call('panel-stop')
  assert.equal(stopMaterial.isError, false, JSON.stringify(stopMaterial))
  const afterDispatch = { action: 'detail', targetId: stopMaterial.value.reference.entryId }
  assert.equal(overview(childId).value, overview(agent.session.id).value)
  const laterSource = { reference: (await lookup(afterDispatch, 'read_data', child)).reference }
  assert.match((await lookup(laterSource, 'open_reference', child)).content, /later private parent input/)
  assert.deepEqual((await lookup({ query: 'later private parent input' }, 'search_sources', child)).hits, [])
  preference = { model: 'primary' }
  const selection = agent.model.current()
  agent.model.select({ provider: 'missing-provider', model: 'unavailable' })
  await assistTool('assist')
  await waitFor(() => assert.equal(assistedItem()?.status, 'attention'))
  assert.equal(assistedItem().navigate.kind, 'workbench')
  assert.equal(backlogItem(), undefined, '路由不可用只提示一次')
  agent.model.select(selection)
  const beforePanelRequest = auxiliary.length
  await assistTool('assist')
  await waitFor(() => assert.equal(auxiliary.length, beforePanelRequest + 1))
  const pendingItem = assistedItem()
  assert.equal(pendingItem.stoppable, true)
  assert.equal((await deliveryService.requestAssisted('alice', otherProject.agent)).state, 'deferred', '同一模块的其他会话不得并发发送同一批材料')
  assert.equal(await activities.stop(commandAgent.session.id, pendingItem.id), false)
  assert.equal(auxiliary.at(-1).signal.aborted, false)
  assert.equal(await activities.stop(agent.session.id, pendingItem.id), true)
  assert.equal(auxiliary.at(-1).signal.aborted, true)
  assert.equal(assistedItem().status, 'canceled')
  // 面板先显示取消，后续独立的失败用例须等上一笔用量结算且任务已释放。
  await waitFor(async () => {
    assert.equal((await assistTool('status')).value.assistedConsolidation.budget.attempts.at(-1).state, 'cancelled')
    assert.equal(agent.cancel, originalCancel)
  })
  heldAuxiliary = false; omitUsage = false
  const failureReasons = new Set(), beforeFailures = auxiliary.length
  const pendingBeforeFailures = overview(agent.session.id).value
  for (const model of failedFinishes.keys()) {
    agent.model.select(selection)
    await send('retry pending material')
    agent.model.select({ provider: 'fixture', model })
    await assistTool('assist')
    await waitFor(async () => {
      assisted = (await assistTool('status')).value.assistedConsolidation
      assert.equal(assisted.state, 'failed')
      assert.equal(assisted.budget.attempts.at(-1).state, 'failed')
    })
    assert.equal(assistedItem()?.status, 'failed')
    assert.equal(overview(agent.session.id).value, pendingBeforeFailures)
    assert.deepEqual(assistedItems().filter(item => item.state === 'backlog').map(item => item.status), ['attention'])
    assert.equal(assisted.budget.attempts.at(-1).reason, assisted.reason)
    assert.equal(assistedItem().details.description[0], assisted.reason)
    assert.ok(assisted.notice.includes(assisted.reason))
    assert.doesNotMatch(JSON.stringify(assisted), /private provider detail|fixture response/)
    failureReasons.add(assisted.reason)
  }
  assert.equal(failureReasons.size, failedFinishes.size)
  assert.equal(auxiliary.length - beforeFailures, failedFinishes.size)
  assert.deepEqual(backlogItem().navigate, { kind: 'memory-organize', moduleId: 'alice' })
  assert.equal(await activities.stop(agent.session.id, backlogItem().id), false)
  assert.equal(backlogItem()?.state, 'backlog')
  const owed = await pending({}, otherProject.agent)
  let clearedBacklog = false
  const releaseBacklog = activities.subscribe(agent.session.id, event => {
    if (!event.items.some(item => item.state === 'backlog')) clearedBacklog = true
  })
  const settled = await lookup({ action: 'consolidate', refs: owed.entries.map(row => row.entryId), text: '另一会话清空积压', expectedRevision: owed.revision }, 'write_data', otherProject.agent).finally(releaseBacklog)
  assert.equal(clearedBacklog, true, '其他会话整理清零后主动推送清除提醒')
  assert.equal(settled.publication.state, 'published')
  assert.equal(settled.publication.processed, owed.total)
  assert.equal(settled.publication.remaining, 0)
  assert.equal((await pending()).total, 0)
  assert.equal(overview(agent.session.id).value, '0')
  assert.deepEqual(overview(agent.session.id).navigate, { kind: 'workbench', moduleId: 'alice' })
  assert.equal(backlogItem(), undefined)
  assert.equal((await assistTool('status')).value.assistedConsolidation.budget.notified, false)
  assert.equal(assistedItem()?.status, 'failed', '其他会话清零不抹去发起会话的失败')
  assert.deepEqual(assistedItems(otherProject.agent.session.id), [])
  agent.model.select(selection)
  followShared()
  const nextMaterial = await call('after-backlog-cleared')
  assert.equal(nextMaterial.isError, false)
  const afterClear = (await assistTool('status')).value.assistedConsolidation
  assert.equal(afterClear.notice, undefined, '新材料不能恢复旧失败提示')
  assert.equal(backlogItem(), undefined)
  assert.equal(afterClear.reason, assisted.reason)
  await send('budget round')
  for (let i = 0; i < 4; i++) await lookup({ action: 'append', type: 'build.handoff', handoff: true, text: '长度检查' + i + '🙂"'.repeat(1100) }, 'write_data')
  const abstracts = await lookup({ action: 'recall', query: '长度检查' })
  assert.equal(abstracts.total, 4)
  assert.equal(abstracts.entries.length, 3)
  assert.ok(Buffer.byteLength(JSON.stringify(abstracts)) <= 2048)
  assert.ok(Buffer.byteLength(JSON.stringify(await lookup({ action: 'resume' }))) <= 1024)
  const requestDetail = { action: 'detail', targetId: abstracts.entries[0].id }
  const detailPage = await lookup(requestDetail)
  const pageBytes = Buffer.byteLength(JSON.stringify(detailPage))
  assert.ok(pageBytes <= 4096)
  assert.equal(detailPage.entry.id, requestDetail.targetId)
  for (let bytes = pageBytes; bytes <= 8192; bytes += pageBytes) {
    assert.deepEqual(await lookup(requestDetail), detailPage, '同轮重复读取不受累计字节数限制')
  }
  const decision = { action: 'append', type: 'decision', data: { topic: '修订核验' }, ref: 'fixture', text: '旧决定' }
  const a = (await lookup(decision, 'write_data')).reference.entryId
  const publish = (refs, text, error = false) => consolidate({ refs, text, expectedRevision: owner.status(dir).revision }, error)
  const revisionSummary = await publish([a], '修订前发布摘要')
  const note = (await lookup({ action: 'append', type: 'fact', text: '独立事项' }, 'write_data')).reference.entryId
  await publish([revisionSummary.candidateId, note], '修订前发布摘要的派生')
  const candidate = await propose({ ref: a, text: '修订前学习', layer: 'core' })
  await manage({ action: 'learning-confirm', learningId: candidate.value.learning.id })
  const revisionLearning = () => owner.learning(dir).some(row => row.id === candidate.value.learning.id)
  assert.equal(await revisionLearning(), true)
  assert.equal((await lookup({ action: 'recall', query: '修订前发布摘要' })).total, 2)
  const b = (await lookup({ ...decision, text: '新决定', targetId: a }, 'write_data')).reference.entryId
  assert.equal((await lookup({ action: 'recall', query: '修订前发布摘要' })).total, 0)
  assert.equal(await revisionLearning(), false)
  assert.equal((await lookup({ action: 'list', targetId: a })).entries[0].supersededBy, b)
  assert.deepEqual((await pending()).entries.filter(row => [a, b].includes(row.entryId)).map(row => row.entryId), [b])
  await publish([a, b], '拒绝旧引用', true)
  await publish([revisionSummary.candidateId, b], '拒绝旧派生', true)
  await publish([b], '新决定的摘要')
  await lookup({ action: 'append', type: '撤回', invalidate: true, targetId: b, text: '作废', ref: 'fixture' }, 'write_data')
  assert.equal((await pending()).entries.some(row => row.entryId === b || row.type === '撤回'), false)
  assert.equal((await lookup({ action: 'recall', query: '新决定的摘要' })).total, 0)
  for (const plugin of [(await peer('@deepseek-ai/dsh-fs-local')).default, LocalSubprocessRuntime, LocalSandboxProvider]) await root.use(plugin)
  await root.use(SandboxPolicyService, { workspaceRoot: home })
  await root.use(NodePtcRuntime)
  await agent.ctx.use({ inject: ['tools', 'ptcRuntime', 'workingDirectory'], apply(ctx) {
    const registry = new PtcToolRegistry(ctx, { name: 'run_code', runtime: ctx.ptcRuntime })
    registry.register(ctx.tools.get('write_data', agent))
    registry.register(ctx.tools.get('read_data', agent))
    ctx.tools.include(registry)
  } })
  const { createPromptConfigs } = await import('../../src/engine/schema.ts')
  const removeGuide = coordinator.registerPreset('ledger-guide', {
    sourceId: 'ledger-guide', ctx: root,
    configs: createPromptConfigs([{ id: 'memory-ledger', position: 'after-all', text: '普通账本提示', dedupe: 'none' }]),
  })
  mkdirSync(join(secondDir, 'data'), { recursive: true })
  writeFileSync(join(secondDir, 'module.yml'), 'id: bob\nmodules: [module-data]\nrules: []\n')
  restoreModuleRules(secondDir)
  mounted.push('bob')
  const recordTurn = createUserMessage({ content: [{ type: 'text', text: '记录进展' }], source: { kind: 'user' } })
  const append = 'await tools.write_data({moduleId:"alice",action:"append",type:"fact",text})'
  const appendSecond = 'await tools.write_data({moduleId:"bob",action:"append",type:"task",text})'
  programs.push(`const text="visible"; inspect((${append}).reference.entryId)`,
    `for (const text of ["one","two","three"]) { ${append}; ${appendSecond} } inspect("saved")`,
    `const text="later"; ${append}; ${appendSecond}; inspect("saved")`)
  const start = primaryRequests.length
  await send(recordTurn)
  removeGuide()
  const ids = owner.records(dir)
    .filter(row => row.rootMessageId === recordTurn.id && row.pending).map(row => row.entryId)
  assert.equal(ids.length, 5)
  const requests = primaryRequests.slice(start)
  const notices = messages => messages.filter(row => row.source?.kind === 'prompt-tool' && row.source.memoryLedgerReceipt === true)
  assert.deepEqual(requests.map(messages => notices(messages).length), [0, 0, 2, 2])
  const receipts = notices(requests.at(-1))
  assertNotice(receipts[0].source, { moduleId: 'alice' })
  assertNotice(receipts[1].source, { moduleId: 'bob' })
  const secondIds = owner.records(secondDir).map(row => row.entryId)
  assert.equal(secondIds.length, 4)
  assert.equal(receipts[1].content[0].text, secondIds.slice(0, 2).map(id => 'bob / ' + id).join('\n'))
  mounted.pop()
  const notice = notices(requests[2])[0]
  assertNotice(requests[2].at(-3).source, { ruleId: 'memory-ledger' })
  assert.equal(requests[2].at(-3).content[0].text, '普通账本提示')
  assert.deepEqual(requests[2].slice(-2), receipts)
  assert.equal(notice.content[0].text, `alice / ${ids[1]}\nalice / ${ids[2]}`, '回执只列出待整理引用')
  assert.deepEqual(ids.map(id => notice.content.some(block => block.text?.includes(id))), [false, true, true, false, false])
  assert.equal(requests[2].findLast(row => row.role === 'tool').content[0].text.trim(), 'saved')
  assert.deepEqual(requests[2].slice(0, requests[1].length), requests[1], '补充引用时保留已有请求前缀')
  const readPending = 'inspect(JSON.stringify(await tools.read_data({moduleId:"alice",action:"pending",limit:1})))'
  const startOrganizing = primaryRequests.length
  programs.push(readPending, page => {
    const { entryId, summary } = page.entries[0]
    const args = { moduleId: 'alice', action: 'consolidate', text: '整理：' + summary, refs: [entryId], expectedRevision: page.revision }
    return `inspect(JSON.stringify((await tools.write_data(${JSON.stringify(args)})).publication))`
  }, readPending)
  await send('整理一条')
  const [before, receipt, after] = primaryRequests.slice(startOrganizing + 1).map(messages => JSON.parse(messages.findLast(row => row.role === 'tool').content[0].text))
  assert.equal(receipt.state, 'published')
  assert.equal(receipt.processed, 1)
  assert.equal(receipt.remaining, before.total - 1)
  assert.equal(receipt.remaining, after.total)
  assert.equal(receipt.revision, after.revision)
  assert.notEqual(after.entries[0]?.entryId, before.entries[0].entryId)
  const autoTurn = async (turn, pause = false) => {
    agent.session.append('turn/start', { turn })
    agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'auto-' + turn }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const saved = await call('auto-' + turn)
    assert.equal(saved.isError, false)
    if (pause) await manage({ action: 'disable' })
    agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    await new Promise(resolve => setImmediate(resolve))
    return saved.value.reference.entryId
  }
  heldAuxiliary = true
  try {
    const beforePause = auxiliary.length
    assert.equal((await assistTool('assist')).isError, false)
    await waitFor(() => assert.equal(auxiliary.length, beforePause + 1))
    await manage({ action: 'disable' })
    assert.equal(auxiliary.at(-1).signal.aborted, true, '暂停记录立即取消在途辅助整理')
    assert.equal(backlogItem(), undefined)
  } finally { heldAuxiliary = false }
  await manage({ action: 'enable' })
  await send('automatic recording')
  const waitForAssist = state => waitFor(async () => {
    assisted = (await assistTool('status')).value.assistedConsolidation
    assert.equal(assisted.state, state)
    assert.notEqual(assisted.budget.attempts.at(-1)?.state, 'reserved')
  }, { timeout: 5000 })
  const batchRefs = start => auxiliary.slice(start).map(request => JSON.parse(request.messages[0].content[0].text).materials.map(row => row.ref))
  sawBacklog = false
  const automaticBaseline = auxiliary.length
  const automaticText = 'updated fixture prompt'
  setPrompts(promptRule(automaticText))
  const autoDefinition = loadModuleDefinition(dir)
  commitModuleDefinition(autoDefinition, autoDefinition.text + smallBatch)
  await variables.edit(dir, agent.session.id, { changes: { organize: 'yes' }, expectedRevision: variables.read(dir, agent.session.id).revision }, { signal })
  const dispatch = createRuleRuntime(agent.ctx, { agent, variableStore })
  const dispatchRule = options => [{ moduleId: 'alice', rules: compileRules([{
    id: 'organize-backlog',
    if: { all: [
      { scope: { audience: 'main', modelScope: 'pro' } },
      { activity: { activityId: 'memory-overview', state: 'pending', op: 'gte', value: '3' } },
      { variable: { scope: 'session', key: 'organize', value: 'yes' } },
    ] },
    then: [{ id: 'auto', kind: 'auxiliary-dispatch', task: 'memory-organize', ...options }],
  }], { moduleId: 'alice' }) }]
  dispatch.replace(dispatchRule())
  const pausedEntry = await autoTurn(99, true)
  const pendingLoads = evidenceLoads
  const pausedPage = await pending({ limit: 1 })
  assert.equal(evidenceLoads, pendingLoads, '暂停时查待整理清单不读取历史')
  assert.equal(pausedPage.total, after.total + 1, '暂停仍可读取积压')
  assert.equal(overview(agent.session.id).value, String(pausedPage.total))
  assert.equal(overview(agent.session.id).navigate.kind, 'workbench', '暂停时不引导发起整理')
  assert.equal((await assistTool('assist')).isError, true)
  assert.equal((await runLookup({ action: 'learn', layer: 'experience', ref: pausedEntry, text: 'paused learning', expectedRevision: owner.status(dir).revision }, 'write_data')).isError, true)
  await consolidate({ text: 'paused publication', refs: [pausedEntry], expectedRevision: pausedPage.revision }, true)
  assert.equal(auxiliary.length, automaticBaseline, '回合结束前暂停，不能再向辅助模型发送已记材料')
  const gap = createUserMessage({ content: [{ type: 'text', text: 'PAUSED MATERIAL' }], source: { kind: 'user' } })
  await send(gap)
  assert.equal((await call('during-pause')).isError, true)
  await owner.dispose()
  owner = await openMemoryKnowledge(facility, loadKnowledgeSession)
  assert.equal(owner.status(dir).continuity.enabled, false, '重新挂载不改变暂停选择')
  dispatch.replace([])
  await manage({ action: 'enable' })
  await send('RESUMED MATERIAL')
  const beforeDispatch = assistedItem()?.id
  await autoTurn(100)
  assert.equal(assistedItem()?.id, beforeDispatch, '有写账但没有派遣规则时不启动自动整理')
  await publish((await pending()).entries.map(row => row.entryId), '整理既有记录')
  otherProject.agent.send(createUserMessage({ content: [{ type: 'text', text: 'older material' }], source: { kind: 'user' } }), 'next-turn', true)
  await otherProject.agent.whenIdle()
  const unavailableEntry = (await lookup({ action: 'append', type: 'fact', text: 'other session' }, 'write_data', otherProject.agent)).reference.entryId
  dispatch.replace(dispatchRule())
  const batch = [unavailableEntry, await autoTurn(101)]
  assert.equal(assistedItem()?.id, beforeDispatch, '积压不足三条时不自动派遣')
  const loadsBeforeAssist = evidenceLoads
  evidenceObservation = () => { throw new Error('fixture unavailable history') }
  try {
    batch.push(await autoTurn(102))
    await waitFor(() => assert.equal(overview(agent.session.id).value, '0'), { timeout: 5000 })
    await waitForAssist('published')
    assert.equal(evidenceLoads, loadsBeforeAssist)
    assert.deepEqual(batchRefs(automaticBaseline), batch.map(ref => [ref]))
    assert.deepEqual(auxiliary.slice(automaticBaseline).map(call => call.system), batch.map(() => automaticText))
    assert.deepEqual([assisted.processed, assisted.remaining], [3, 0])
    const route = ({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort })
    assert.deepEqual([route(auxiliary[0]), route(auxiliary.at(-1))], [
      { ...dedicated.model, reasoningEffort: dedicated.reasoningEffort },
      { ...sharedModel.model, reasoningEffort: sharedModel.reasoningEffort },
    ])
  } finally { evidenceObservation = undefined }
  commitModuleDefinition(loadModuleDefinition(dir), autoDefinition.text)
  const { readModuleFacts } = await import('../../src/host/module-params.ts')
  assert.deepEqual(readModuleFacts(dir).effectiveModules, ['module-data'], '仅启用数据能力时仍可由规则自动派遣')
  dispatch.replace(dispatchRule({ assistedInputTarget: 1 }))
  const beforeDrain = auxiliary.length
  const recovered = [await autoTurn(103), await autoTurn(105), await autoTurn(106)]
  await waitFor(() => assert.equal(overview(agent.session.id).value, '0'), { timeout: 5000 })
  await waitForAssist('published')
  assert.deepEqual(batchRefs(beforeDrain), recovered.map(ref => [ref]))
  assert.deepEqual([assisted.processed, assisted.remaining, (await pending()).total], [3, 0, 0])
  assert.deepEqual(assisted.budget.attempts.slice(-3).map(row => row.state), ['published', 'published', 'published'])
  assert.equal(backlogItem(), undefined)

  assert.equal(owner.publications(dir).at(-1).content, 'fixture response')
  await send('manual batch')
  const beforeManual = auxiliary.length, manual = []
  for (const row of [{ text: '保留构建方案' }, { text: '过期临时核对', pending: true }, { text: '过期临时交接', handoff: true }]) {
    manual.push((await lookup({ action: 'append', type: 'fact', ...row }, 'write_data')).reference.entryId)
  }
  const resumable = async () => (await lookup({ action: 'resume' })).entries.map(row => row.id).filter(id => manual.includes(id))
  assert.deepEqual(await resumable(), [manual[2], manual[1]])
  organizerReplies.push('FORGET [2,3]\n保留方案摘要')
  assert.equal((await assistTool('assist')).isError, false)
  await waitForAssist('published')
  assert.deepEqual(batchRefs(beforeManual), [manual], '手动整理仍按模块输入目标一次处理三条')
  const materials = JSON.parse(auxiliary[beforeManual].messages[0].content[0].text).materials
  assert.deepEqual(materials.map(row => row.number), [1, 2, 3])
  assert.deepEqual(assisted.reference.refs, [manual[0]])
  assert.deepEqual((await lookup({ action: 'recall', query: '保留构建方案' })).entries.map(row => row.id), [manual[0]])
  assert.equal(owner.publications(dir).at(-1).content, '保留方案摘要')
  assert.equal((await lookup({ action: 'recall', query: '保留方案摘要' })).entries[0].type, 'publication')
  assert.equal((await lookup({ action: 'recall', query: '过期临时' })).total, 0, '被遗忘的记录退出检索')
  assert.deepEqual(await resumable(), [])
  assert.equal((await lookup({ action: 'list', view: 'pending', targetId: manual[1] })).total, 0)
  const history = await lookup({ action: 'list', query: '过期临时' })
  assert.deepEqual(history.entries.map(row => row.id), manual.slice(1))
  assert.equal((await pending()).total, 0)

  dispatch.replace(dispatchRule())
  const beforeInherited = auxiliary.length
  const inherited = [await autoTurn(107), await autoTurn(108), await autoTurn(109)]
  await waitFor(() => assert.equal(overview(agent.session.id).value, '0'), { timeout: 5000 })
  await waitForAssist('published')
  assert.deepEqual(batchRefs(beforeInherited), [inherited], '清空动作输入目标后自动整理恢复模块默认值')

  dispatch.replace(dispatchRule({ assistedInputTarget: 1 }))
  const beforeYield = auxiliary.length
  holdAt = beforeYield + 2
  const interrupted = [await autoTurn(110), await autoTurn(111), await autoTurn(112)]
  await waitFor(() => assert.equal(auxiliary.length, holdAt), { timeout: 5000 })
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'interrupt next batch' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(auxiliary.at(-1).signal.aborted, true)
  await waitForAssist('cancelled')
  assert.deepEqual(batchRefs(beforeYield), [[interrupted[0]], [interrupted[1]]])
  assert.deepEqual((await pending()).entries.map(row => row.entryId), interrupted.slice(1))
  assert.deepEqual(assisted.budget.attempts.slice(-2).map(row => row.state), ['published', 'cancelled'])
  assert.equal(sawBacklog, false, '正常续批与输入打断期间不闪现积压提醒')

  const beforeCancel = auxiliary.length
  onPublishedCharge = () => agent.cancel({ kind: 'user' }, { keepInbox: true })
  const cancelBatch = [...interrupted.slice(1), await autoTurn(113)]
  await waitFor(() => assert.equal(auxiliary.length, beforeCancel + 1))
  await waitForAssist('cancelled')
  onPublishedCharge = undefined
  assert.deepEqual(batchRefs(beforeCancel), [[cancelBatch[0]]], '结算期间取消不得发送下一批')
  assert.deepEqual((await pending()).entries.map(row => row.entryId), cancelBatch.slice(1))
  assert.equal(assisted.budget.notified, false)
  assert.equal(agent.cancel, originalCancel)

  const failRoute = root.auxiliaryModel.registerPreference('module-auxiliary', () => ({ model: { provider: 'fixture', model: 'timeout' } }))
  const beforeFailure = auxiliary.length
  try {
    const retryBatch = [...cancelBatch.slice(1), await autoTurn(114)]
    await waitForAssist('failed')
    assert.equal(auxiliary.length, beforeFailure + 1)
    assert.deepEqual((await pending()).entries.map(row => row.entryId), retryBatch)
    assert.equal(backlogItem()?.status, 'attention')
    assert.equal(assisted.budget.notified, true)
    await publish(retryBatch, '手动清理中断和失败的批次')
  } finally { failRoute(); dispatch.dispose() }
  await send('invalid batch number')
  for (const text of ['短暂材料一', '短暂材料二']) await lookup({ action: 'append', type: 'fact', text }, 'write_data')
  const beforeInvalid = await pending()
  assert.equal(beforeInvalid.total, 2)
  const summaryCount = owner.publications(dir).length
  organizerReplies.push('FORGET [1,3]\n不应发布')
  assert.equal((await assistTool('assist')).isError, false)
  await waitForAssist('failed')
  assert.deepEqual(await pending(), beforeInvalid, '越界编号不能使同批有效编号生效或改变整理版本')
  assert.equal(owner.publications(dir).length, summaryCount)

  await send('forget entire batch')
  organizerReplies.push('FORGET [1,2]')
  assert.equal((await assistTool('assist')).isError, false)
  await waitForAssist('published')
  assert.deepEqual([assisted.processed, assisted.remaining], [2, 0])
  assert.equal((await lookup({ action: 'recall', query: '短暂材料' })).total, 0)
  assert.equal(owner.publications(dir).length, summaryCount, '整批遗忘不生成摘要')
  const reviewAll = async text => {
    await send('review full ledger')
    assert.equal((await pending()).total, 0)
    const history = await lookup({ action: 'list', limit: 100 })
    assert.equal(history.entries.length, history.total)
    const active = history.entries.filter(row => row.event !== 'invalidate' && !row.supersededBy && !row.closedBy && !row.invalidatedBy)
    const start = auxiliary.length
    organizerReplies.push(text)
    const review = await runLookup({ action: 'assist', full: true }, 'write_data')
    assert.equal(review.isError, false, JSON.stringify(review.error))
    await waitForAssist('published')
    const batches = batchRefs(start)
    assert.ok(batches.length > 1, '全量复核按输入预算续批')
    assert.deepEqual(batches.flat().sort(), active.map(row => row.id).sort())
    assert.deepEqual([assisted.full, assisted.processed, assisted.remaining], [true, active.length, 0])
    const summaries = await lookup({ action: 'recall', query: '全量复核摘要' })
    assert.deepEqual(summaries.entries.map(row => row.text), [text])
  }
  await reviewAll('全量复核摘要初版')
  assert.equal((await lookup({ action: 'recall', query: '保留方案摘要' })).total, 0)
  await reviewAll('全量复核摘要新版')
  assert.equal((await pending()).total, 0)
  const afterAutomatic = auxiliary.length
  await send('unload assisted job')
  assert.equal((await call('unload-pending')).isError, false)
  const { createMemoryAssisted } = await import('../../src/runtime/memory-assisted.ts')
  const { latestHumanInput } = await import('../../src/host/memory-writing.ts')
  let organizer, stateAtCleanup
  const plugin = root.use({ inject: ['agents', 'llm'], apply(ctx) {
    organizer = createMemoryAssisted(ctx, () => owner, () => dir, latestHumanInput)
    ctx.effect(() => () => {
      stateAtCleanup = organizer.status('alice', agent).budget.attempts.at(-1).state
      organizer.dispose()
    })
  } })
  await plugin
  heldAuxiliary = true
  try {
    await organizer.request('alice', agent)
    await waitFor(() => assert.equal(auxiliary.length, afterAutomatic + 1))
  } finally { await plugin.dispose(); heldAuxiliary = false }
  assert.equal(auxiliary.at(-1).signal.aborted, true)
  assert.equal(stateAtCleanup, 'cancelled', '卸载须在释放服务前取消辅助流并结算预算')
  await send('replace running prompt')
  heldAuxiliary = true
  try {
    assert.equal((await assistTool('assist')).isError, false)
    await waitFor(() => assert.equal(auxiliary.length, afterAutomatic + 2))
    setPrompts(promptRule('replacement'))
    assert.ok(auxiliary.at(-1).signal.aborted, '提示规则被替换时在途请求立即取消')
    await waitForAssist('cancelled')
  } finally { heldAuxiliary = false }
  await send('conflict on generating')
  setPrompts(promptRule(manualText), { ...promptRule('conflicting', 'duplicate'), if: { activity: { activityId: 'memory-assisted', state: 'generating' } } })
  const beforeConflict = auxiliary.length
  assert.equal((await assistTool('assist')).isError, false)
  await waitForAssist('failed')
  assert.equal(auxiliary.length, beforeConflict, '生成状态下出现提示冲突时不能发送材料')
  await root.subagents.drainDescendants([agent])
  const task = 'review-note', inputVariable = 'review.source', outputVariable = 'review.result'
  const taskText = 'Check this note only.'
  const configureTask = trigger => setPrompts(
    { id: 'missing-prompt', then: [{ id: 'skip', kind: 'auxiliary-dispatch', trigger, task: 'missing', inputVariable, outputVariable }] },
    { id: 'note-prompt', then: [{ id: 'prompt', kind: 'auxiliary-prompt', task, text: taskText }] },
    { id: 'note-run', then: [{ id: 'process', kind: 'auxiliary-dispatch', trigger, task, inputVariable, outputVariable }] },
  )
  const moduleVars = () => lookup({ resource: 'variable', scope: 'module', action: 'list' })
  const setVariable = async (key, value) => lookup({
    resource: 'variable', scope: 'module', action: 'set', key, value, expectedRevisions: (await moduleVars()).revisions,
  }, 'write_data')
  const taskRequests = () => auxiliary.filter(request => request.purpose === 'module-auxiliary')
  const output = async () => (await moduleVars()).variables[outputVariable]
  await setVariable('unrelated', 'EXCLUDED')
  await setVariable(inputVariable, '  ')
  await setVariable(outputVariable, 'unchanged')
  configureTask('turn-end')
  await send('empty input')
  assert.equal(taskRequests().length, 0)
  assert.equal(await output(), 'unchanged')
  const input = 'review material\n{{literal}}'
  await setVariable(inputVariable, input)
  await manage({ action: 'disable' })
  await send('run review')
  await waitFor(async () => assert.equal(await output(), 'fixture response'))
  assert.equal(taskRequests().length, 1, '记录暂停和另一个任务缺失提示词不影响独立变量任务')
  await manage({ action: 'enable' })
  const [review] = taskRequests()
  assert.equal(review.system, taskText)
  assert.deepEqual(review.tools, [])
  assert.deepEqual(review.messages.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: [{ type: 'text', text: input }] },
  ])
  assert.equal((await moduleVars()).variables[inputVariable], input)
  const priorJobs = new Set(assistedItems().map(item => item.id))
  taskGate = Promise.withResolvers()
  try {
    await send('update while generating')
    await waitFor(() => assert.equal(taskRequests().length, 2))
    await setVariable(outputVariable, 'newer edit')
  } finally { taskGate.resolve(); taskGate = undefined }
  await waitFor(() => assert.ok(assistedItems().some(item => !priorJobs.has(item.id) && item.status === 'failed')))
  assert.equal(await output(), 'newer edit', '任务结束时版本过期，不覆盖并发编辑')

  const beforeEmpty = new Set(assistedItems().map(item => item.id))
  const stopEmpty = root.auxiliaryModel.registerPreference('module-auxiliary', () => ({ model: { provider: 'fixture', model: 'empty-output' } }))
  try {
    await send('ignore empty result')
    await waitFor(() => assert.ok(assistedItems().some(item => !beforeEmpty.has(item.id) && item.status === 'failed')))
    assert.equal(await output(), 'newer edit', '空结果不覆盖变量')
  } finally { stopEmpty() }
  configureTask('interval')
  const releasePeriodic = maintenance.mount(agent.ctx, maintenanceConfig, writer)
  try {
    await maintenance.tick('alice', agent)
    await send('interval only')
    assert.equal(taskRequests().length, 3, '挂载、按需刷新与回合结束不触发定时任务')
    taskGate = Promise.withResolvers()
    const busy = agent.runMaintenance(() => taskGate.promise)
    const cycle = maintenance.tick('alice')
    try {
      await waitFor(() => assert.equal(taskRequests().length, 4, '独立变量任务不等待宿主索引维护空闲'))
    } finally { taskGate.resolve(); taskGate = undefined; await busy }
    await cycle
    assert.equal(maintenanceOf(agent).status, 'done')
    await waitFor(async () => assert.equal(await output(), 'fixture response'))
    assert.equal(taskRequests().length, 4)
    assert.equal((await moduleVars()).variables.unrelated, 'EXCLUDED')
    const missing = deliveryRetrieval.mount(agent.ctx, { paths: [], sessions: ['missing-session'] }, writer)
    try {
      await maintenance.tick('alice')
      assert.equal(maintenanceOf(agent).status, 'failed')
      assert.equal(taskRequests().length, 5, '历史检索失败不阻断独立变量任务')
    } finally { missing() }
  } finally { releasePeriodic() }

  const other = otherProject.agent
  other.model.select({ provider: 'fixture', model: 'flash' })
  const periodic = { id: 'run', kind: 'auxiliary-dispatch', trigger: 'interval', task, inputVariable, outputVariable }
  const periodicRules = [
    { id: 'prompt', then: [{ id: 'body', kind: 'auxiliary-prompt', task, text: taskText }] },
    { id: 'pro', if: { scope: { modelScope: 'pro' } }, then: [{ ...periodic, channelOrder: 20 }] },
    { id: 'flash', if: { scope: { modelScope: 'flash' } }, then: [{ ...periodic, channelOrder: 10 }] },
    { id: 'both', then: [{ ...periodic, channelOrder: 30 }] },
  ]
  setPrompts(...periodicRules)
  otherRules.replace([{ moduleId: 'alice', rules: compileRules(periodicRules) }])
  const wake = { ...maintenanceConfig, wake: true }
  const beforeWake = primaryRequests.length
  const releaseFirst = maintenance.mount(agent.ctx, wake, writer)
  const releaseSecond = maintenance.mount(other.ctx, wake, { ...writer, agent: other })
  try {
    await maintenance.tick('alice', agent)
    const start = taskRequests().length
    await maintenance.tick('alice')
    await Promise.all([agent.whenIdle(), other.whenIdle()])
    const runs = taskRequests().slice(start)
    assert.equal(runs.length, 3, '同名任务按独立动作各执行一次，跨会话命中不重复')
    assert.deepEqual(runs.slice(0, 2).map(row => row.sessionId), [other.session.id, agent.session.id])
    assert.equal(primaryRequests.length, beforeWake, '多会话下不向任意成员发送心跳')
  } finally { releaseSecond(); releaseFirst(); otherRules.replace([]) }

  const mixedStart = auxiliary.length
  await setVariable(outputVariable, 'before mixed dispatch')
  mounted.push('bob')
  const bobVariable = { moduleId: 'bob', resource: 'variable', scope: 'module' }
  await lookup({ ...bobVariable, action: 'set', key: inputVariable, value: input,
    expectedRevisions: (await lookup({ ...bobVariable, action: 'list' })).revisions }, 'write_data')
  const mixed = (moduleId, order) => ({ moduleId, rules: compileRules([
    promptRule(moduleId + ' organize'),
    { id: 'review', then: [
      { id: 'prompt', kind: 'auxiliary-prompt', task, text: moduleId + ' review' },
      { id: 'process', kind: 'auxiliary-dispatch', task, inputVariable, outputVariable, channelOrder: order + 20 },
    ] },
    { id: 'organize', then: [{ id: 'auto', kind: 'auxiliary-dispatch', task: 'memory-organize', channelOrder: order }] },
  ]) })
  prompts.replace([mixed('alice', 20), mixed('bob', 10)])
  await send('mixed dispatch')
  await waitFor(async () => assert.equal(await output(), 'fixture response'))
  assert.deepEqual(auxiliary.slice(mixedStart).map(request => request.system), ['bob organize', 'alice organize', 'bob review', 'alice review'])
  const queuedStart = auxiliary.length
  taskGate = Promise.withResolvers()
  try {
    await send('cancel queued dispatch')
    await waitFor(() => assert.equal(auxiliary.at(-1).system, 'bob review'))
    const next = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'interrupt' }] })
    agent.inject(next)
    assert.ok(auxiliary.at(-1).signal.aborted)
    agent.inbox.remove(next.id)
  } finally { taskGate.resolve(); taskGate = undefined }
  await waitFor(() => assert.ok(assistedItems().some(item => item.navigate.moduleId === 'bob' && item.status === 'canceled')))
  assert.equal(auxiliary.length, queuedStart + 1, '新输入阻止排队的其他模块继续派遣')
  setPrompts()
  deliveryService.detached('bob', agent)
  mounted.pop()
  deliveryService.detached('alice', agent)
  assert.deepEqual(assistedItems(), [])
  await manage({ action: 'disable' })
  await send('AFTER DISABLE')
  assert.equal((await call()).isError, true)
})

test('会话面板停止所属会话的维护周期并在卸载后清除索引活动', { timeout: 10000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'memory-maintenance-activity-'))
  t.after(async () => { await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'alice')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(SessionDataPersisted)
  for (const plugin of [Llm, Projections, Prompt, Tools, Native, Agents, Loop]) await root.use(plugin)
  const { installMemoryRuntime } = await import('../../src/runtime/memory-runtime.ts')
  const host = { root: home, target: () => ({ id: 'alice', dir }) }
  const activities = installSessionActivities(root)
  installMemoryRuntime(root, host, () => ['alice'], () => undefined)
  root.provide(SESSION_ACTIVITIES_SERVICE, activities)
  const first = await root.agents.create({ sessionId: 'maintenance-first' })
  const other = await root.agents.create({ sessionId: 'maintenance-other' })
  const agent = first.agent
  const service = root.get(MEMORY_MAINTENANCE_SERVICE)
  const mount = { agent, moduleId: 'alice', sourceModuleDir: dir }
  const config = { enabled: true, audience: 'all', wake: false, budgetBytes: 12288, intervalMs: 60000 }
  const resume = Promise.withResolvers()
  const busy = agent.runMaintenance(() => resume.promise)
  const release = service.mount(agent.ctx, config, mount)
  const cycle = service.tick('alice')
  const item = () => activities.snapshot(agent.session.id).items[0]
  try {
    await new Promise(resolve => setImmediate(resolve))
    const waiting = item()
    assert.equal(waiting?.status, 'waiting')
    assert.equal(waiting.navigate.moduleId, 'alice')
    assert.deepEqual(activities.snapshot(other.agent.session.id).items, [])
    assert.equal(await activities.stop(other.agent.session.id, waiting.id), false)
    assert.equal(await activities.stop(agent.session.id, waiting.id), true)
    await cycle
    assert.equal(item().status, 'canceled')
  } finally { resume.resolve(); await busy }

  await service.tick('alice')
  assert.equal(item().status, 'done', '未配置检索时仍可单独维护模块快照')
  const retrieval = root.get(toolServiceName('retrieval'))
  const releaseMissing = retrieval.mount(agent.ctx, { paths: [], sessions: ['missing-session'] }, mount)
  try {
    await service.tick('alice')
    assert.equal(item().status, 'failed', '已配置的检索会话无法读取时报告维护失败')
  } finally { releaseMissing() }
  const releaseRetrieval = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, mount)
  const stages = new Set()
  const unsubscribe = activities.subscribe(agent.session.id, snapshot => stages.add(snapshot.items[0]?.status))
  const otherMount = { ...mount, agent: other.agent }
  const releaseOtherRetrieval = retrieval.mount(other.agent.ctx, { paths: [], sessions: [] }, otherMount)
  const releaseOther = service.mount(other.agent.ctx, config, otherMount)
  const otherItem = () => activities.snapshot(other.agent.session.id).items[0]
  assert.equal(otherItem().status, 'inactive')
  await Promise.all([service.tick('alice', agent), service.tick('alice', other.agent)])
  assert.equal(otherItem().status, 'done', '两个会话同时刷新同一模块时仍可接续写入快照')
  releaseOther()
  releaseOtherRetrieval()
  assert.ok(stages.has('running'))
  assert.equal(item().status, 'done')
  release()
  assert.equal(item(), undefined)
  unsubscribe()
  releaseRetrieval()
  await first.dispose()
  await other.dispose()
})

test('保留宿主委派上限与真实 Agent 血缘、取消与释放', { timeout: 10000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'pt36-lineage-'))
  const runtimes = [], handles = [], entered = new Map(), starts = [], ends = []
  t.after(async () => {
    for (const runtime of runtimes) runtime.dispose()
    for (const handle of handles) await handle.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  class HeldModel extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream(request) {
      entered.get(request.sessionId)?.resolve()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      await new Promise((_, reject) => {
        if (request.signal.aborted) reject(request.signal.reason)
        else request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
    }
  }
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(SessionDataPersisted)
  for (const plugin of [Llm, Projections, Prompt, Tools, Native, Agents]) await root.use(plugin)
  await root.use(Loop)
  root.provide('workingDirectory', { get: session => session.header.cwd ?? home, ensure: async () => home, set: async () => home })
  await root.use(Subagents)
  await root.use(Spawn, { providerName: 'spawn' })
  const disposeOfficialToolOwners = installOfficialToolLimitOwners(root)
  t.after(disposeOfficialToolOwners)
  const toolOwner = root.use(Tool, { provider: 'spawn', maxDepth: 1 })
  await toolOwner
  root.llm.registerAdapter(['memory'], new HeldModel())
  root.on('subagent/start', info => {
    starts.push(info)
    entered.set(info.id, Promise.withResolvers())
  })
  root.on('subagent/end', info => { ends.push(info) })
  const parentHandle = await root.agents.create({ sessionId: 'pt36-parent', agentOptions: { provider: 'memory', model: 'held' }, meta: { cwd: home } })
  handles.push(parentHandle)
  const parent = parentHandle.agent
  const rules = depth => [{ moduleId: 'lineage', rules: compileRules([{ id: 'depth', then: [
    { id: 'depth', kind: 'host-control', capability: 'delegation-limits', value: { maxDepth: depth } },
  ] }]) }]
  const parentRuntime = createRuleRuntime(parent.ctx, { agent: parent })
  runtimes.push(parentRuntime)
  parentRuntime.replace(rules(2))
  const prepare = async agent => {
    const context = { agent, scope: scopeOf(agent.ctx), signal: new AbortController().signal }
    const toolStep = ToolStep.capture(agent.ctx.tools, agent)
    await agent.ctx.systemPrompt.assemble({ ...context, toolStep })
    return { ...context, toolStep }
  }
  const call = async (frame, name) => (await frame.agent.ctx.tools.execute({ ...frame, calls: [
    { type: 'tool-call', id: name, name: 'subagent', arguments: JSON.stringify({ name, description: 'lineage fixture', prompt: 'Wait for cancellation' }) },
  ] })).results[0].result
  const accepted = await prepare(parent)
  assert.equal(delegationLimitsStatus(parent, accepted, 'maxDepth').available, true)
  const notice = (id, action) => ({ id, kind: 'inject-text', config: { layer: 'subagent-end', text: id, params: { action } } })
  const external = notice('external', 'inject-main-external')
  assert.throws(() => compileRules([{ id: 'restricted', if: { memory: { pending: true } }, then: [external] }]), /memory reminder/)
  const sibling = { id: 'other', then: [notice('other', 'observe')] }
  const local = { id: 'local-only', then: [notice('local', 'inject-main'), notice('observe')] }
  const remoteRule = { id: 'external-only', if: { names: { allow: ['remote'] } }, then: [external] }
  let plan, instances
  const publish = (settings, definitions) => {
    const ruleRevisions = Object.fromEntries(definitions.map(({ id }) => [id, `${id}:${settings}`]))
    plan = compileRulePlan(definitions, { configOrder: { 'external-only': 20 }, ruleRevisions }, plan)
    instances = instantiateCompiledRules(plan, undefined, instances)
    parentRuntime.replace([...rules(0), { moduleId: 'notifications', rules: instances }])
  }
  publish(1, [local, sibling, remoteRule])
  const spawned = await call(await prepare(parent), 'reviewer')
  assert.equal(spawned.isError, false, JSON.stringify(spawned))
  assert.deepEqual(spawned.value, { kind: 'activation', name: 'reviewer' })
  const childId = root.sessionProjections.getProjections(parent.session).values.subagentCatalog.find(entry => entry.name === 'reviewer').id
  assert.notEqual(childId, 'reviewer')
  assert.notEqual(childId, parent.session.id)
  const child = root.agents.get(childId)
  assert.ok(child)
  await entered.get(childId).promise
  assert.equal(child.session.header.parentSession, parent.session.id)
  assert.equal(starts[0].parentSessionId, parent.session.id)
  assert.equal(starts[0].id, childId)
  assert.deepEqual(root.subagents.namesOf(child), { self: 'reviewer', parent: 'lead' })
  assert.equal(root.subagents.rootOf(child), parent)
  const childRuntime = createRuleRuntime(child.ctx, { agent: child })
  runtimes.push(childRuntime)
  childRuntime.replace(rules(1))
  const childDenied = await call(await prepare(child), 'nested')
  assert.equal(childDenied.isError, true)
  assert.match(childDenied.error.message, /depth 2 exceeds maxDepth 1/)
  assert.equal(starts.length, 1, 'child observes the official one-level limit')
  const finish = Promise.withResolvers()
  root.subagents.registerProvider({
    name: 'remote', capabilities: { agentOptions: false, agentPreset: false, depthLimit: false }, inheritsParentContext: false,
    async start() { return { id: 'remote-task', result: finish.promise, async dispose() {} } },
  })
  const activation = await root.subagents.startActivation({
    parent: child, provider: 'remote', label: 'remote', delivery: 'caller', signal: accepted.signal, prompt: [],
  })
  parentRuntime.replace([...rules(0), { moduleId: 'notifications', rules: instances.filter(rule => rule.id !== sibling.id) }])
  publish(2, [local, { ...sibling, enabled: false }, remoteRule])
  publish(3, [local, remoteRule])
  finish.resolve({ stopReason: 'completed', output: [] })
  assert.equal((await activation.result).stopReason, 'completed')
  const [remote] = ends
  assert.equal(remote.local, false)
  assert.equal(remote.parentSessionId, child.id)
  const notices = agent => agent.inbox.nextStep.filter(message => message.source?.kind === 'prompt-tool')
  const messages = agent => notices(agent).map(message => message.content[0].text)
  assert.deepEqual(messages(parent), ['external'])
  assertNotice(notices(parent)[0].source, { moduleId: 'notifications', ruleId: remoteRule.id })
  assert.deepEqual(messages(child), [])
  const carrier = scopeTarget(root.subagents, parent)
  const stale = { ...remote, runId: 'stale' }
  root.emit(carrier, 'subagent/start', stale)
  await root.subagents.drainDescendants([parent])
  assert.equal(root.agents.get(childId), undefined)
  assert.equal(ends.length, 2)
  assert.equal(ends[1].id, childId)
  assert.equal(ends[1].parentSessionId, parent.session.id)
  assert.equal(ends[1].stopReason, 'aborted')
  root.emit(carrier, 'subagent/end', stale)
  root.emit(carrier, 'subagent/end', remote)
  const pending = { ...remote, runId: 'pending', parentSessionId: parent.id }
  root.emit(carrier, 'subagent/start', pending)
  root.emit(carrier, 'subagent/end', { ...pending, parentSessionId: child.id })
  root.emit(scopeTarget(root.subagents, child), 'subagent/end', pending)
  root.emit(carrier, 'subagent/end', { ...pending, runId: 'unknown' })
  parentRuntime.replace([])
  publish(3, [local, remoteRule])
  root.emit(carrier, 'subagent/end', pending)
  const replaced = { ...pending, runId: 'replaced' }
  root.emit(carrier, 'subagent/start', replaced)
  publish(4, [local, { ...remoteRule, then: [{ ...external, config: { ...external.config, text: 'changed' } }] }])
  root.emit(carrier, 'subagent/end', replaced)
  assert.deepEqual(messages(parent), ['external', 'local'])
  assertNotice(notices(parent)[1].source, { moduleId: 'notifications', ruleId: local.id })
  assert.equal(child.session.snapshotEvents().findLast(event => event.type === 'turn/end').data.reason.kind, 'aborted')
  await toolOwner.dispose()
  assert.equal(delegationLimitsStatus(parent, accepted, 'maxDepth').available, false)
})

test('activityOf 与 Agent 装配在长会话中不调用 snapshotEvents() 全量扫描', { timeout: 20000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'pt-o1-activity-'))
  const dir = join(home, 'modules', 'alice')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  restoreModuleRules(dir)
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const { openMemoryKnowledge } = await import('../../src/host/memory-knowledge.ts')
  const { installMemoryRuntime } = await import('../../src/runtime/memory-runtime.ts')
  const { registerDataTools } = await import('../../src/runtime/module-data-tools.ts')
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { loadKnowledgeSession } = await import('../../src/runtime/memory-knowledge.ts')
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(storage.default)
  root.provide('settings', {})
  await root.use(json, { root: join(home, 'storage') })
  await root.use(domain, { backend: 'json' })
  root.provide('workingDirectory', { get: session => session.header.cwd ?? home, ensure: async () => home, set: async () => home })
  const owner = await openMemoryKnowledge(root.storageDomain, (id, signal) => loadKnowledgeSession(root, id, signal))
  const variables = await openSessionVariables(root.storageDomain)
  const handles = []
  let assembly
  t.after(async () => {
    assembly?.dispose()
    for (const handle of handles) await handle.dispose()
    await variables.dispose()
    await owner.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const host = { root: join(home, 'modules'), target: () => ({ id: 'alice', dir }) }
  let enabled = false
  assert.equal(root.get('sessionData'), undefined)
  const observation = installMemoryRuntime(root, host, () => (enabled ? ['alice'] : []), () => variables, () => owner)
  await root.use(SessionDataPersisted)
  for (const plugin of [Llm, Projections, Prompt, Tools, Native, Agents, Loop]) await root.use(plugin)
  class IdleModel extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['fixture'], new IdleModel())
  registerDataTools(root, host, observation, () => variables, () => owner)
  await new Promise(resolve => setImmediate(resolve))

  const emptyHandle = await root.agents.create({ sessionId: 'o1-empty-session', agentOptions: { provider: 'fixture', model: 'idle' }, meta: { cwd: home } })
  handles.push(emptyHandle)
  const longHandle = await root.agents.create({ sessionId: 'o1-long-session', agentOptions: { provider: 'fixture', model: 'idle' }, meta: { cwd: home } })
  handles.push(longHandle)
  const longSession = longHandle.agent.session
  longSession.append('turn/start', { turn: 1 })
  for (let step = 1; step <= 250; step++) {
    longSession.append('step/start', { turn: 1, step })
    longSession.append('step/end', { turn: 1, step })
  }
  const latestTime = Date.UTC(2026, 11, 1, 12, 30, 0)
  longSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(longSession.seq, 502)

  const originalEmptySnapshot = emptyHandle.agent.session.snapshotEvents.bind(emptyHandle.agent.session)
  const originalLongSnapshot = longSession.snapshotEvents.bind(longSession)
  let emptySnapshotCalls = 0
  let longSnapshotCalls = 0
  emptyHandle.agent.session.snapshotEvents = (...args) => { emptySnapshotCalls++; return originalEmptySnapshot(...args) }
  longSession.snapshotEvents = (...args) => { longSnapshotCalls++; return originalLongSnapshot(...args) }

  enabled = true
  const statusOf = async () => (await root.tools.execute({
    agent: longHandle.agent,
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'status', name: 'read_data', arguments: JSON.stringify({ moduleId: 'alice', action: 'status' }) }],
  })).results[0].result
  const s1 = await statusOf()
  assert.equal(s1.isError, false, JSON.stringify(s1))
  assert.equal(s1.value.observation.activityAt, new Date(longSession.eventAt(longSession.seq - 1).time).toISOString())
  const s2 = await statusOf()
  assert.equal(s2.value.observation.activityAt, s1.value.observation.activityAt)
  assert.equal(longSnapshotCalls, 0, 'activityOf 在有 sessionData 时不得调用 snapshotEvents() 全量扫描')

  const originalNow = Date.now
  Date.now = () => latestTime
  try {
    longSession.append('turn/start', { turn: 2 })
    longSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  } finally { Date.now = originalNow }
  const s3 = await statusOf()
  assert.equal(s3.value.observation.activityAt, new Date(latestTime).toISOString())
  assert.equal(longSnapshotCalls, 0, '追加事件后 activityOf 仍为 O(1) 不触发 snapshotEvents()')

  assembly = createAgentAssembly(root, { moduleRoot: join(home, 'modules'), enabledModules: () => ['alice'] })
  await assembly.refresh()
  assert.equal(emptySnapshotCalls, 0, '空会话装配不全量扫描')
  assert.equal(longSnapshotCalls, 0, '长会话装配不全量扫描')
})
