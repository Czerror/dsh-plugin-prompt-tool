import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs'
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
import { SESSION_ACTIVITIES_SERVICE, SOUL_MAINTENANCE_SERVICE, toolServiceName } from '../../src/engine/service-names.ts'
import { installSessionActivities } from '../../src/runtime/session-activities.ts'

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

test('连续记录沿真实消息和工具执行，重放不增原文，旧历史与暂停期间材料不纳入', { timeout: 30000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'soul-record-'))
  const dir = join(home, 'modules', 'alice')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  const { commitModuleDefinition, loadModuleDefinition, restoreModuleRules } = await import('../../src/host/module-slices.ts')
  restoreModuleRules(dir)
  writeFileSync(join(dir, 'data', 'SELF.src.md'), 'USER SKELETON')
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const { createUserMessage, createAssistantMessage, createToolResultMessage } = await peer('@deepseek-ai/dsh-llm')
  const { openSoulKnowledge } = await import('../../src/host/soul-knowledge.ts')
  const { installSoulRuntime } = await import('../../src/runtime/soul-runtime.ts')
  const { registerTuiCommand } = await import('../../src/runtime/tui.ts')
  const Commands = await peer('@deepseek-ai/dsh-commands')
  const { registerSoulLedgerTools } = await import('../../src/runtime/soul-ledger-tools.ts')
  const { registerManageSoulTool } = await import('../../src/runtime/manage-soul.ts')
  const { registerModuleFileTools } = await import('../../src/runtime/module-file-tools.ts')
  const { readSoulLedgerProjection } = await import('../../src/host/soul-ledger.ts')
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
  const failedFinishes = new Map([
    ['truncated', { kind: 'max-tokens' }],
    ['tool-request', { kind: 'tool-calls' }],
    ['timeout', { kind: 'error', failure: { code: 'TIMEOUT', message: 'private provider detail' } }],
    ['unknown', { kind: 'fixture-unknown' }],
    ['empty-output', { kind: 'stop' }],
  ])
  const primaryRequests = []
  const programs = []
  let heldAuxiliary = false, holdAt = 0, omitUsage = false, replaceOnPrepare = false
  class Model extends LlmAdapter {
    async resolveModel(provider, id) {
      if (replaceOnPrepare) replaceEvidence = true
      const levels = provider === 'fixture' ? ['ultra'] : ['off', 'high']
      return { provider, id, name: id, reasoning: { efforts: levels.map(id => ({ id, name: id })) } }
    }
    async *stream(request) {
      modelCalls++
      if (request.purpose) auxiliary.push(request)
      else primaryRequests.push(structuredClone(request.messages))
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
      yield { type: 'block-end', index: 0, block: { type: 'text', text: request.model === 'empty-output' ? '' : 'fixture response' } }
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
  let failDerived = false, failPublication = false, bindingsTable, bindingId, onConflict, onPublishedCharge
  const facility = { async open(definition) {
    const domain = await root.storageDomain.open(definition)
    return { close: () => domain.close(), table(name) {
      const table = domain.table(name)
      return new Proxy(table, { get(target, key) {
        if (key === 'put') return async (id, value) => {
          if (definition.name === 'prompt_tool_soul_memory_conflicts') onConflict?.()
          if (definition.name === 'prompt_tool_soul_memory') { bindingsTable = table; bindingId = id }
          if (value.attempts?.at(-1)?.state === 'published') onPublishedCharge?.()
          if (failPublication && value.publications?.length) { failPublication = false; throw new Error('injected publication CAS failure') }
          if (failDerived && value.records?.length > (target.get(id)?.records?.length ?? 0)) { failDerived = false; throw new Error('injected derived persistence failure') }
          return target.put(id, value)
        }
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
  } }
  let replaceEvidence = false, replaceAfterLoads = 0, replacedSeq = -1, commandObservation, learningObservation, evidenceObservation, evidenceLoads = 0
  const loadKnowledgeSession = async id => {
    evidenceLoads++
    if (evidenceObservation) await evidenceObservation(id)
    if (id === 'command-cas' && commandObservation) await commandObservation()
    if (learningObservation) { const observe = learningObservation; learningObservation = undefined; await observe() }
    if (replaceAfterLoads > 0 && --replaceAfterLoads === 0) replaceEvidence = true
    const session = root.sessions.get(id)
    const events = session?.snapshotEvents().map(event => replaceEvidence && event.seq === replacedSeq ? { ...event, data: { ...event.data, replacement: true } } : event)
    return events && { id, header: session.header, snapshotEvents: () => events }
  }
  const initializationError = new Error('injected knowledge open failure')
  let assistedClosed = false
  await assert.rejects(openSoulKnowledge({ async open(definition) {
    if (definition.name === 'prompt_tool_soul_memory') throw initializationError
    const opened = await root.storageDomain.open(definition)
    return { table: name => opened.table(name), async close() { await opened.close(); assistedClosed = true; throw new Error('injected cleanup failure') } }
  } }, loadKnowledgeSession), error => error === initializationError)
  assert.equal(assistedClosed, true, '知识域初始化失败须释放已打开的真实辅助预算域')
  let owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const variables = await openSessionVariables(root.storageDomain)
  t.after(() => variables.dispose())
  t.after(async () => { await root.subagents.drainDescendants([agent]); for (const handle of handles) await handle.dispose(); await owner.dispose(); await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const host = { root: join(home, 'modules'), target: () => ({ id: 'alice', dir }) }
  const excluded = new Set()
  const activities = installSessionActivities(root)
  root.provide(SESSION_ACTIVITIES_SERVICE, activities)
  const { installPreStepCoordinator } = await import('../../src/runtime/pre-step-coordinator.ts')
  const coordinator = installPreStepCoordinator(root)
  const { installRuleActivities } = await import('../../src/runtime/rule-activities.ts')
  const modulesOf = id => root.agents.get(id) && !excluded.has(id) ? ['alice'] : []
  installRuleActivities(root, host.root, activities, modulesOf, () => variables)
  const observation = installSoulRuntime(root, host, modulesOf, () => variables, () => owner)
  registerSoulLedgerTools(root, host, () => owner)
  registerManageSoulTool(root, host, observation, () => variables, () => owner)
  const { registerManageVariablesTool } = await import('../../src/runtime/manage-variables.ts')
  registerManageVariablesTool(root, host, () => variables)
  registerModuleFileTools(root, host, () => owner)
  await root.use({ name: 'command-cas-test', inject: ['commands'], apply: scope => {
    registerTuiCommand(scope, () => [], () => ({ available: true, providers: ['fixture'] }), async () => ({}), id => id === 'alice' ? dir : '', undefined, undefined, () => owner)
  } })
  await new Promise(resolve => setImmediate(resolve))
  const signal = new AbortController().signal
  const { createHash } = await import('node:crypto')
  const legacyId = 'other-legacy-session'
  const legacyPath = 'data/.soul/state-' + createHash('sha256').update(legacyId).digest('hex') + '.json'
  const legacyContent = JSON.stringify({ version: 1, sessionId: legacyId, mark: { text: 'PRIVATE_LEGACY_MARK', recordedAt: new Date().toISOString() } })
  mkdirSync(join(dir, 'data', '.soul'), { recursive: true })
  writeFileSync(join(dir, legacyPath), legacyContent)
  assert.equal(variables.read(dir, legacyId).variables['soul.mark'], 'PRIVATE_LEGACY_MARK')
  const earlyTool = async (name, args, from = agent) => (await root.tools.execute({ agent: from, signal, calls: [{ type: 'tool-call', id: 'early-' + name, name, arguments: JSON.stringify({ moduleId: 'alice', ...args }) }] })).results[0].result
  assert.equal((await earlyTool('module_read', { path: legacyPath })).isError, true)
  assert.equal((await earlyTool('module_append', { path: legacyPath, content: 'overwrite' })).isError, true)
  const legacyRetrieval = root.get(toolServiceName('retrieval'))
  const unmountLegacy = legacyRetrieval.mount(agent.ctx, { paths: [legacyPath], sessions: [] }, { agent, sourceModuleId: 'alice', sourceModuleDir: dir })
  const legacySearch = await earlyTool('search_sources', { query: 'PRIVATE_LEGACY_MARK' })
  assert.deepEqual(legacySearch.value.hits, [])
  const legacyReference = { kind: 'file', moduleId: 'alice', path: legacyPath, start: 0, end: legacyContent.length, revision: createHash('sha256').update(legacyContent).digest('hex') }
  assert.equal((await earlyTool('open_reference', { reference: legacyReference })).isError, true)
  unmountLegacy()
  const command = async (request, target = agent) => (await root.commands.execute(target, '/prompt-tool knowledge ' + JSON.stringify({ moduleId: 'alice', ...request }), [], signal)).result
  const status = async () => {
    const result = await command({ action: 'status' })
    assert.equal(result.kind, 'success', result.text)
    return JSON.parse(result.text)
  }
  agent.send(createUserMessage({ content: [{ type: 'text', text: 'OLD HISTORY' }], source: { kind: 'user' } }), 'next-turn', true)
  await agent.whenIdle()
  const initial = await status()
  assert.equal(initial.state, 'unbound')
  assert.equal(initial.continuity.enabled, false)
  assert.equal(initial.continuity.nextAction, undefined)
  assert.ok(initial.revision)
  const overviewFile = { path: 'data/.soul/overview.md' }
  writeFileSync(join(dir, overviewFile.path), 'PRIVATE OVERVIEW')
  const unboundChild = await root.agents.create({ sessionId: 'unbound-child', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: home, origin: 'subagent', parentSession: agent.session.id, delegationDepth: 1 } })
  handles.push(unboundChild)
  assert.equal((await earlyTool('module_read', overviewFile)).value.content, 'PRIVATE OVERVIEW')
  assert.equal((await earlyTool('module_read', overviewFile, unboundChild.agent)).isError, true)
  const childRevision = owner.status(dir, unboundChild.agent.session.id).revision
  assert.equal((await command({ action: 'enable', expectedRevision: childRevision }, unboundChild.agent)).kind, 'error')
  for (const request of [{ action: 'resume' }, { action: 'recall', query: 'OLD HISTORY' }]) {
    const result = await earlyTool('soul_ledger', request)
    assert.equal(result.isError, true)
    assert.equal(result.error.message, initial.continuity.guidance)
  }
  assert.equal((await command({ action: 'status', sessionId: 'foreign' })).kind, 'error')
  assert.equal((await command({ action: 'enable', expectedRevision: initial.revision, projectDirectory: home })).kind, 'error')
  assert.equal((await command({ action: 'enable', expectedRevision: initial.revision })).kind, 'error', '命令只能恢复已启用模块的记录')
  assert.equal(owner.bindingState(dir), 'unbound')
  const { setModuleEnabled } = await import('../../src/host/config-store.ts')
  await owner.manage(dir, { moduleId: 'alice', action: 'enable', expectedRevision: initial.revision }, agent.session.id, signal,
    () => assert.equal(root.sessions.get(agent.session.id), agent.session), () => setModuleEnabled(host.root, 'alice', true))
  assert.equal((await command({ action: 'disable', expectedRevision: initial.revision })).kind, 'error')
  const manage = action => owner.manage(dir, { moduleId: 'alice', ...action, expectedRevision: owner.status(dir, agent.session.id).revision }, agent.session.id, signal)
  const send = async message => { agent.send(message, 'next-turn', true); await agent.whenIdle(); await owner.observe(dir, agent.session.id) }
  await owner.observe(dir, agent.session.id)
  const maintenance = root.get(SOUL_MAINTENANCE_SERVICE)
  const maintenanceConfig = { enabled: true, audience: 'all', wake: false, budgetBytes: 4096, intervalMs: 60000 }
  const releaseMaintenance = maintenance.mount(agent.ctx, maintenanceConfig,
    { agent, sourceModuleId: 'alice', sourceModuleDir: dir })
  const idle = activities.snapshot(agent.session.id).items.find(item => item.producerId === 'soul-maintenance')
  assert.equal(idle?.status, 'inactive', '已启用记忆的会话在没有刷新任务时仍应显示维护状态')
  assert.equal(idle.navigate.moduleId, 'alice')
  assert.equal(await activities.stop(agent.session.id, idle.id), false)
  releaseMaintenance()
  const overview = sessionId => activities.snapshot(sessionId).items.find(item => item.producerId === 'soul-overview')
  assert.equal(overview(agent.session.id)?.value, '0')
  assert.equal(activities.snapshot(agent.session.id).items.length, 1)
  const commandAgentHandle = await root.agents.create({ sessionId: 'command-cas', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: home } })
  handles.push(commandAgentHandle)
  const commandAgent = commandAgentHandle.agent
  const active = await status()
  assert.equal(active.continuity.enabled, true)
  assert.equal(active.binding, undefined, '状态只提供启停版本，不回传授权记录')
  const commandRevision = active.revision
  assert.equal(owner.participant(dir, commandAgent.session.id), undefined)
  let observedCommand, releaseCommand
  const commandObserved = new Promise(resolve => { observedCommand = resolve })
  const commandReleased = new Promise(resolve => { releaseCommand = resolve })
  commandObservation = async () => { observedCommand(); await commandReleased }
  let commandSettled = false
  const pendingCommand = command({ action: 'disable', expectedRevision: commandRevision }, commandAgent).finally(() => { commandSettled = true })
  try {
    await Promise.race([commandObserved, pendingCommand.then(() => assert.fail('命令未经过开启后的observe'))])
    assert.ok(commandAgent.session.snapshotEvents().some(event => event.type === 'command/run'), '持续记忆开启后的真实command/run必须进入observe的会话读取')
    assert.equal(commandSettled, false, '管理命令必须等待前面的观察队列')
  } finally { commandObservation = undefined; releaseCommand() }
  const disabled = await pendingCommand
  assert.equal(disabled.kind, 'success', disabled.text)
  assert.equal(bindingsTable.get(bindingId).participants, undefined, '命令会话的观察状态不写入绑定')
  assert.equal((await command({ action: 'enable', expectedRevision: commandRevision }, commandAgent)).kind, 'error', '真实命令生命周期后的旧控制版本必须拒绝')
  const off = await status()
  assert.equal(off.continuity.enabled, false)
  const commandEnabled = await command({ action: 'enable', expectedRevision: off.revision }, commandAgent)
  assert.equal(commandEnabled.kind, 'success', JSON.stringify(commandEnabled))
  const message = createUserMessage({ content: [{ type: 'text', text: 'keep this project decision' }], source: { kind: 'user' } })
  await send(message)
  const { createSourceRetrievalProvider } = await import('../../src/runtime/source-retrieval.ts')
  const retrieval = createSourceRetrievalProvider(host, loadKnowledgeSession, () => owner)
  const releaseTestRetrieval = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, { agent, sourceModuleId: 'alice', sourceModuleDir: dir })
  t.after(releaseTestRetrieval)
  const search = async query => {
    const callId = 'recall-' + query
    agent.session.append('tool/call', { callId, name: 'search_sources', arguments: JSON.stringify({ moduleId: 'alice', query }) })
    const result = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'recall-' + query, name: 'search_sources', arguments: JSON.stringify({ moduleId: 'alice', query }) }] })).results[0].result
    assert.equal(result.isError, false, JSON.stringify(result))
    agent.session.append('tool/result', { message: createToolResultMessage({ callId, content: [{ type: 'text', text: JSON.stringify(result.value) }], isError: false }) }, { surfaceOp: 'append' })
    await owner.observe(dir, agent.session.id)
    return result.value
  }
  const privateAssistant = agent.session.append('assistant/message', { message: createAssistantMessage({ source: { provider: 'fixture', model: 'normal' }, content: [{ type: 'reasoning', text: 'PRIVATE REASONING MARKER' }, { type: 'text', text: 'PUBLIC ASSISTANT MARKER' }] }), stream: [{ text: 'PRIVATE STREAM MARKER' }] }, { surfaceOp: 'append' })
  const injected = agent.session.append('user/message', { id: 'injected-context', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'DERIVED CONTEXT MARKER' }] }, { surfaceOp: 'append' })
  agent.session.append('tool/call', { callId: 'external-fact', name: 'fixture_external', arguments: '{}' })
  const external = agent.session.append('tool/result', { message: createToolResultMessage({ callId: 'external-fact', content: [{ type: 'text', text: 'EXTERNAL OBSERVATION MARKER' }], isError: false }) }, { surfaceOp: 'append' })
  agent.session.append('tool/call', { callId: 'derived-state', name: 'manage_soul', arguments: JSON.stringify({ action: 'learn' }) })
  const derivedState = agent.session.append('tool/result', { message: createToolResultMessage({ callId: 'derived-state', content: [{ type: 'text', text: 'DERIVED LEARNING MARKER' }], isError: false }) }, { surfaceOp: 'append' })
  agent.session.append('tool/call', { callId: 'legacy-recall', name: 'module_search', arguments: '{}' })
  agent.session.append('tool/result', { message: createToolResultMessage({ callId: 'legacy-recall', content: [{ type: 'text', text: 'LEGACY RECALL MARKER' }], isError: false }) }, { surfaceOp: 'append' })
  await owner.observe(dir, agent.session.id)
  assert.deepEqual((await search('PUBLIC ASSISTANT MARKER')).hits, [], '本回合助手输出不能被同回合搜索自召回')
  const dirty = owner.status(dir).binding
  assert.deepEqual(dirty.histories ?? [], [], '未写账的会话不持久登记自动来源')
  const { revisionOf } = await import('../../src/host/module-write.ts')
  const legacySource = (id, event, version = revisionOf(JSON.stringify(event))) => ({ id, sessionId: agent.session.id, seqs: [event.seq], versions: [version], revoked: false, automatic: true })
  dirty.histories = [legacySource('legacy-derived-context', injected), legacySource('legacy-derived-state', derivedState),
    legacySource('legacy-assistant', privateAssistant), legacySource('same-seq-stale-version', privateAssistant, 'stale-version')]
  await bindingsTable.put(bindingId, dirty)
  await send(createUserMessage({ content: [{ type: 'text', text: 'next retrieval turn' }], source: { kind: 'user' } }))
  const publicHits = (await search('PUBLIC ASSISTANT MARKER')).hits
  assert.equal(publicHits.length, 1, '同seq多个授权版本中任一匹配即可回取公开正文')
  assert.equal(publicHits[0].reference.seqs[0], privateAssistant.seq)
  assert.doesNotMatch(publicHits[0].content, /PRIVATE REASONING|PRIVATE STREAM|tool-call/)
  assert.deepEqual((await search('DERIVED CONTEXT MARKER')).hits, [], '旧automatic注入污染记录读时也排除')
  assert.deepEqual((await search('OLD HISTORY')).hits, [], '临时搜索不暴露启用前的消息')
  assert.deepEqual((await search('PRIVATE REASONING MARKER')).hits, [])
  assert.deepEqual((await search('PRIVATE STREAM MARKER')).hits, [])
  assert.deepEqual((await search('DERIVED LEARNING MARKER')).hits, [])
  assert.deepEqual((await search('LEGACY RECALL MARKER')).hits, [], '旧工具名产生的检索回执也不能成为新证据')
  const externalHits = (await search('EXTERNAL OBSERVATION MARKER')).hits
  assert.deepEqual(externalHits.map(hit => hit.reference.seqs[0]), [external.seq], '真实工具执行观察保留且不接纳伪作者')
  assert.match(externalHits[0].content, /fixture_external/)
  assert.deepEqual((await search('next retrieval turn')).hits.map(hit => hit.reference.seqs[0]), [agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source?.kind === 'user').seq], '搜索回执不回灌为下一次搜索证据')
  const open = async reference => (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'open-public', name: 'open_reference', arguments: JSON.stringify({ moduleId: 'alice', reference }) }] })).results[0].result
  assert.equal((await open(externalHits[0].reference)).value.content, externalHits[0].content, '未写账的工具观察可在当前会话追溯')
  assert.equal(owner.status(dir).binding.histories?.some(row => row.seqs.includes(external.seq)) ?? false, false, '临时检索不补登记')
  const opened = await open(publicHits[0].reference)
  assert.equal(opened.isError, false, JSON.stringify(opened))
  assert.equal(opened.value.content, publicHits[0].content, '新引用回取与搜索使用相同公开投影')
  const { makeSessionReference } = await import('../../src/engine/retrieval-reference.ts')
  const legacy = makeSessionReference('alice', agent.session.id, agent.session.snapshotEvents(), [privateAssistant.seq])
  const legacyOpened = await open(legacy)
  assert.equal(legacyOpened.isError, false, '既有显式原事件引用保持版本和偏移协议')
  assert.equal(legacyOpened.value.content, JSON.stringify(privateAssistant))
  const timelineResult = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'timeline-public', name: 'search_sources', arguments: JSON.stringify({ moduleId: 'alice', mode: 'timeline', query: 'PUBLIC ASSISTANT MARKER' }) }] })).results[0].result
  assert.equal(timelineResult.isError, false, JSON.stringify(timelineResult))
  assert.deepEqual(timelineResult.value.hits.map(hit => hit.content), [publicHits[0].content])
  const attachmentInput = createUserMessage({ content: [], source: { kind: 'user' } })
  agent.session.append('user/message', attachmentInput, { surfaceOp: 'append' })
  await owner.observe(dir, agent.session.id)
  assert.equal(owner.participant(dir, agent.session.id).rootMessageId, attachmentInput.id, '无text真实输入仍推进用户根身份')
  await send(message)
  let fresh = await root.agents.create({ sessionId: 'record-new-main', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: join(home, 'modules') } })
  handles.push(fresh)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'new cross-project material' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  await owner.observe(dir, fresh.agent.session.id)
  assert.equal(owner.status(dir, fresh.agent.session.id).continuity.participating, true)
  const call = async (id = 'stable-operation') => (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id, name: 'soul_ledger', arguments: JSON.stringify({ moduleId: 'alice', action: 'append', type: 'fact', text: 'project decision' }) }] })).results[0].result
  const unmountFresh = retrieval.mount(fresh.agent.ctx, { paths: [], sessions: [] }, { agent: fresh.agent, sourceModuleId: 'alice', sourceModuleDir: dir })
  try {
    assert.deepEqual((await earlyTool('search_sources', { query: 'EXTERNAL OBSERVATION MARKER' }, fresh.agent)).value.hits, [])
    assert.equal((await earlyTool('open_reference', { reference: externalHits[0].reference }, fresh.agent)).isError, true, '临时检索引用不能跨会话打开')
  } finally { unmountFresh() }
  evidenceObservation = async id => assert.equal(id, agent.session.id, '登记只核实当前会话')
  failDerived = true
  const firstWrite = await call()
  assert.equal(firstWrite.value.persisted, true)
  assert.equal(firstWrite.value.derived.state, 'failed')
  const failedCounts = () => owner.recording(dir, agent.session.id)
  assert.deepEqual(await owner.withMemory([{ directory: dir, sessionId: agent.session.id }], signal, failedCounts),
    { persisted: 1, pending: 0, derivedFailed: 1 }, '来源登记失败时不得误报账本未写入')
  assert.equal((await owner.withMemory([{ directory: dir, sessionId: fresh.agent.session.id }], signal,
    () => owner.recording(dir, fresh.agent.session.id))).derivedFailed, 0, '首次登记未完成时其他会话不能借原账取得授权')
  await owner.dispose()
  const beforeRecovery = evidenceLoads
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  assert.equal(evidenceLoads, beforeRecovery, '首笔登记失败后冷启动不加载历史正文')
  assert.equal(owner.participant(dir, agent.session.id), undefined, '冷启动恢复账本，不恢复运行期参与身份')
  const coldBinding = owner.status(dir).binding
  const [entry] = readSoulLedgerProjection(dir).entries
  assert.deepEqual(coldBinding.records.map(row => row.entryId), [entry.id])
  assert.deepEqual(coldBinding.histories.filter(row => row.id === entry.origin.sourceId).map(row => row.seqs), [[entry.origin.seq]])
  const first = await call()
  evidenceObservation = undefined
  assert.equal(first.isError, false, JSON.stringify(first))
  assert.equal(first.value.reference.entryId, entry.id)
  assert.equal(readSoulLedgerProjection(dir).total, 1, '重放已恢复的首笔操作不重复记账')
  assert.equal(first.value.persisted, true)
  assert.equal(first.value.reference.rootMessageId, message.id)
  assert.equal(first.value.reference.scope, undefined)
  let lookupId = 0
  const runLookup = async (args, name = 'soul_ledger', from = agent) => (await root.tools.execute({ agent: from, signal, calls: [{ type: 'tool-call', id: 'lookup-' + ++lookupId, name, arguments: JSON.stringify({ moduleId: 'alice', ...args }) }] })).results[0].result
  const lookup = async (...args) => {
    const result = await runLookup(...args)
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  const openedSessions = new Set()
  evidenceObservation = id => openedSessions.add(id)
  for (const invalid of [
    { action: 'consolidate' }, { action: 'consolidate', refs: Array(201).fill(first.value.reference.entryId) },
    { action: 'learn', layer: 'experience', ref: first.value.reference.entryId, assessment: { counterRefs: 1 } },
  ]) {
    const rejected = await runLookup({ ...invalid, text: '非法引用', expectedRevision: owner.status(dir).learningRevision }, 'manage_soul')
    assert.equal(rejected.isError, true)
    assert.doesNotMatch(rejected.error.message, /not iterable/)
  }
  assert.equal(openedSessions.size, 0, '引用形状和数量校验先于原文读取')
  const recalled = await lookup({ action: 'recall', query: 'project decision' })
  assert.deepEqual(recalled.entries.map(row => row.id), [first.value.reference.entryId])
  assert.ok(Buffer.byteLength(JSON.stringify(recalled)) <= 2048)
  const detail = await lookup({ action: 'detail', targetId: recalled.entries[0].id })
  assert.equal(detail.entry['概要'], 'project decision')
  assert.ok(Buffer.byteLength(JSON.stringify(detail)) <= 4096)
  assert.deepEqual((await lookup({ action: 'resume' })).entries, [])
  await lookup({ action: 'list' })
  await retrieval.refresh(agent, 'alice', signal)
  assert.deepEqual([...openedSessions], [], '查正式记忆和刷新索引不能打开历史')
  const original = await lookup({ reference: detail.reference }, 'open_reference')
  assert.match(original.content, /keep this project decision/)
  assert.deepEqual([...openedSessions], [agent.session.id], '只核实原记录的来源会话')
  evidenceObservation = undefined
  const learned = await owner.learn(dir, agent.session.id, { text: 'Keep answers concise', layer: 'core', ref: first.value.reference.entryId, expectedRevision: owner.status(dir).learningRevision }, signal)
  assert.equal(learned.state, 'candidate', '模型不能确认核心变化')
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: fresh.agent.session.id }], undefined, () => owner.learning(dir, fresh.agent.session.id))).length, 0)
  await manage({ action: 'learning-confirm', sourceId: learned.id })
  const memoryRead = callback => owner.withMemory([{ directory: dir, sessionId: fresh.agent.session.id }], signal, callback)
  evidenceObservation = async id => { throw new Error('unexpected session read: ' + id) }
  try {
    await memoryRead(() => {
      assert.equal(owner.records(dir, fresh.agent.session.id)[0].entryId, first.value.reference.entryId)
      assert.equal(owner.learning(dir, fresh.agent.session.id)[0].id, learned.id)
      const sources = owner.sources(dir, fresh.agent.session.id)
      assert.equal(sources.state, 'ready')
      assert.deepEqual(sources.histories, [])
    })
    evidenceObservation = async id => assert.equal(id, agent.session.id)
    await owner.withEvidence([{ directory: dir, sessionId: fresh.agent.session.id, sessionIds: [agent.session.id] }], signal, async verify => {
      assert.deepEqual(new Set(owner.sources(dir, fresh.agent.session.id).histories.map(row => row.sessionId)), new Set([agent.session.id]))
      await verify()
    })
  } finally { evidenceObservation = undefined }
  assert.deepEqual((await lookup({ action: 'recall', query: 'concise' }, 'soul_ledger', fresh.agent)).entries.map(row => row.id), [learned.id])
  const learningDetail = await lookup({ action: 'detail', targetId: learned.id })
  assert.equal(learningDetail.reference.targetId, first.value.reference.entryId)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: fresh.agent.session.id }], undefined, () => owner.learning(dir, fresh.agent.session.id)))[0].text, 'Keep answers concise')
  let learningRuntime = createRuleRuntime(fresh.agent.ctx, { agent: fresh.agent, warnOnce: message => { throw new Error(message) } })
  t.after(() => learningRuntime.dispose())
  const learningRules = [{ moduleId: 'alice', rules: compileRules([{ id: 'self', then: [{ id: 'self', kind: 'inject-text', config: { layer: 'runtime-context', strategy: 'placeholder', fill: 'soul-self', text: 'FIXED CONTEXT' } }, { id: 'persona', kind: 'persona', prefix: 'USER BASE' }] }], { moduleId: 'alice' }) }]
  learningRuntime.replace(learningRules)
  const self = async () => {
    const context = { agent: fresh.agent, scope: scopeOf(fresh.agent.ctx), signal }
    const toolStep = ToolStep.capture(fresh.agent.ctx.tools, fresh.agent)
    return JSON.stringify(await fresh.agent.ctx.systemPrompt.assemble({ ...context, toolStep }))
  }
  const beforeDeliveryReads = evidenceLoads
  const contextSelf = await self()
  assert.match(contextSelf, /Keep answers concise/)
  assert.match(contextSelf, /USER SKELETON.*FIXED CONTEXT/)
  const selfRules = (text = '', options = {}) => [{ moduleId: 'alice', rules: compileRules([{ id: 'self-changes', then: [{
    id: 'self-changes', kind: 'inject-text', config: { layer: 'pre-step', strategy: 'placeholder', fill: 'soul-self-changes', text, dedupe: 'none', mergeMode: 'separate' },
  }] }], { moduleId: 'alice', ...options }) }]
  const changeRules = selfRules()
  const deliveryRetrieval = root.get(toolServiceName('retrieval'))
  const retrievalStatus = deliveryRetrieval.status.bind(deliveryRetrieval)
  t.after(() => { deliveryRetrieval.status = retrievalStatus })
  const isDeliverySource = source => source?.kind?.startsWith('plugin:') && source.moduleId === 'alice' && source.actionId === 'self-changes' && source.ruleId === 'self-changes'
  const deliveryEvents = () => fresh.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && isDeliverySource(event.data.source))
  const { SOUL_SELF_SERVICE } = await import('../../src/engine/service-names.ts')
  const deliveryService = root.get(SOUL_SELF_SERVICE)
  const learningValue = () => deliveryService.withMemory(['alice'], fresh.agent, signal, async () => deliveryService.readValue('alice', 'soul.learning', fresh.agent, signal))
  assert.equal(await learningValue(), 'Keep answers concise')
  const { memoryRoot } = await import('../../src/host/soul-root.ts')
  const boundRoot = memoryRoot(dir)
  renameSync(boundRoot, boundRoot + '.offline')
  try {
    assert.equal(await learningValue(), '', '资料离线时继续装配，不注入失效学习')
    assert.equal(await deliveryService.withMemory(['alice'], fresh.agent, signal, async () =>
      deliveryService.readValue('alice', 'soul.total', fresh.agent, signal)), undefined, '受控记忆离线时不可放开账本读取')
  } finally { renameSync(boundRoot + '.offline', boundRoot) }
  assert.equal(await learningValue(), 'Keep answers concise')
  const permissionsFor = (agent, permissions) => {
    const runtime = createRuleRuntime(agent.ctx, { agent })
    runtime.replace([{ moduleId: 'alice', rules: compileRules([{ id: 'restrict', then: [{ id: 'restriction', kind: 'soul-permissions', ...permissions }] }], { moduleId: 'alice' }) }])
    return runtime
  }
  const { createModuleVariableAdapter } = await import('../../src/runtime/module-variable-adapter.ts')
  const { renderTemplate } = await import('../../src/engine/template-frame.ts')
  const variableStore = createModuleVariableAdapter(host.root, { sessionVariables: () => variables })
  const sessionVars = args => lookup({ scope: 'session', ...args }, 'manage_variables', fresh.agent)
  const templateContext = { agent: fresh.agent, signal }
  const readMark = '{{session.get::soul.mark}}/{{session.get::ordinary}}'
  const markConfig = { id: 'mark', ruleId: 'mark', texts: [readMark], sourceModuleId: 'alice', variableStore }
  const selfPath = join(dir, 'data', 'SELF.src.md')
  const beforeSkeleton = readFileSync(selfPath, 'utf8')
  writeFileSync(selfPath, readMark)
  const initialVariables = variables.read(dir, fresh.agent.session.id)
  await variables.edit(dir, fresh.agent.session.id, { changes: { 'soul.mark': 'PRIVATE STATUS', ordinary: 'ALLOWED' }, expectedRevision: initialVariables.revision }, { signal })
  assert.equal(renderTemplate(markConfig, templateContext), 'PRIVATE STATUS/ALLOWED')
  const beforeRestrict = variableStore.read('alice', templateContext)
  const hidden = createRuleRuntime(fresh.agent.ctx, { agent: fresh.agent, variableStore })
  hidden.replace([{ moduleId: 'alice', rules: compileRules([{ id: 'restrict-mark', if: { variable: { scope: 'session', key: 'ordinary', value: 'ALLOWED' } }, then: [{ id: 'restricted', kind: 'soul-permissions', memory: 'none', append: false }] }], { moduleId: 'alice' }) }])
  try {
    assert.throws(() => beforeRestrict.assertCurrent(templateContext))
    const listed = await sessionVars({ action: 'list' })
    assert.deepEqual(listed.variables, { ordinary: 'ALLOWED' })
    assert.equal((await sessionVars({ action: 'get', key: 'soul.mark' })).value, null)
    assert.equal(renderTemplate(markConfig, templateContext), '/ALLOWED')
    assert.doesNotMatch(await deliveryService.render('alice', fresh.agent, signal), /PRIVATE STATUS/)
    for (const edit of [{ action: 'delete' }, { action: 'set', value: 'blocked' }]) {
      assert.equal((await runLookup({ scope: 'session', key: 'soul.mark', expectedRevisions: listed.revisions, ...edit }, 'manage_variables', fresh.agent)).isError, true)
    }
    const commit = changes => variableStore.commit('alice', { scope: 'session', changes, expectedRevisions: listed.revisions }, templateContext)
    await assert.rejects(commit({ 'soul.mark': 'blocked' }))
    await commit({ note: 'ok' })
    const persisted = variables.read(dir, fresh.agent.session.id)
    assert.equal(persisted.variables['soul.mark'], 'PRIVATE STATUS')
    assert.equal(persisted.variables.note, 'ok')
    assert.equal(await learningValue(), '')
    assert.doesNotMatch((await deliveryService.renderChanges('alice', fresh.agent, signal)).text, /Keep answers concise/)
    assert.doesNotMatch(await deliveryService.render('alice', fresh.agent, signal), /Keep answers concise/)
  } finally {
    hidden.dispose()
    writeFileSync(selfPath, beforeSkeleton)
    await variables.edit(dir, fresh.agent.session.id, { changes: { 'soul.mark': null, note: null, ordinary: null }, expectedRevision: variables.read(dir, fresh.agent.session.id).revision }, { signal })
  }
  assert.ok(await deliveryService.renderChanges('alice', fresh.agent, signal), '未接纳提议不建立基线')
  assert.ok(await deliveryService.renderChanges('alice', fresh.agent, signal), '取消提议后仍可重提')
  assert.equal(evidenceLoads, beforeDeliveryReads, '两种 SELF 投递均不读取来源会话')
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
    assert.equal(deliveryEvents().length, 1, '首次接纳身份后相同有效正文不新增来源消息')
    const delivered = deliveryEvents()[0].data
    assert.equal(delivered.source.sessionId, fresh.agent.session.id)
    assert.equal('sessionId' in delivered.source.soulDelivery, false)
    assert.equal(delivered.content[0].text.includes(fresh.agent.session.id), false)
    assert.match(delivered.content[0].text, /^USER SKELETON/, '首次投递从用户正文开始')
    assert.match(delivered.content[0].text, /Keep answers concise/, '确认的核心偏好进入真实接纳消息')
    assert.match(delivered.content[0].text, /moduleId.*alice/, '正文给出工具所需的来源模块 ID')
    const received = primaryRequests.at(-1).find(message => isDeliverySource(message.source))
    assert.ok(received, '真实模型请求包含本fixture来源消息，拒绝旧SELF或其他来源代替')
    assert.deepEqual(received.content, delivered.content, '模型实际收到已接纳身份消息的确切正文')
  }
  assert.equal(await deliveryService.renderChanges('alice', fresh.agent, signal), null, '已接纳可见身份不重复')
  const ledgerChange = async (type, text) => {
    if (type === 'lead') {
      await owner.observe(dir, fresh.agent.session.id)
      const { appendSoulLedger } = await import('../../src/host/soul-ledger.ts')
      await owner.record(dir, fresh.agent.session.id, `delivery-${text}`, origin => appendSoulLedger(dir, { type, text, ref: 'fixture user explicitly designated this lead' }, { sessionId: fresh.agent.session.id, origin, signal }), signal)
      return
    }
    const result = (await root.tools.execute({ agent: fresh.agent, signal, calls: [{ type: 'tool-call', id: `delivery-${text}`, name: 'soul_ledger', arguments: JSON.stringify({ moduleId: 'alice', action: 'append', type, text }) }] })).results[0].result
    assert.equal(result.isError, false, JSON.stringify(result))
  }
  const advanceDelivery = async text => {
    fresh.agent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'next-turn', true)
    await fresh.agent.whenIdle()
    return deliveryEvents().at(-1).data
  }
  learningRuntime.replace(selfRules('FIXED {{name}}', { variablesEnabled: false, variables: { name: 'dynamic' } }))
  const edited = await advanceDelivery('apply fixed persona')
  assert.match(edited.content[0].text, /USER SKELETON\n\nFIXED \{\{name\}\}/)
  assert.ok(edited.content[0].text.indexOf('moduleId') > edited.content[0].text.indexOf('FIXED'))
  assert.equal(edited.content[0].text.includes(fresh.agent.session.id), false)
  assert.deepEqual(primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))?.content, edited.content)
  const editedCount = deliveryEvents().length
  await advanceDelivery('same fixed persona')
  assert.equal(deliveryEvents().length, editedCount, '未变化的固定人设不重复投递')
  const skeleton = join(dir, 'data', 'SELF.src.md')
  renameSync(skeleton, skeleton + '.bak')
  try {
    learningRuntime.replace(learningRules)
    assert.match(await self(), /FIXED CONTEXT/, '没有旧骨架时仍装配规则人设')
    for (const render of ['render', 'renderChanges']) {
      await assert.rejects(deliveryService[render]('alice', fresh.agent, signal, '  '), /SELF/)
    }
    learningRuntime.replace(selfRules('RULE ONLY'))
    const migrated = await advanceDelivery('use rule only')
    assert.match(migrated.content[0].text, /RULE ONLY/)
    assert.doesNotMatch(migrated.content[0].text, /USER SKELETON/)
    await advanceDelivery('same rule only')
    assert.equal(deliveryEvents().length, editedCount + 1, '仅有规则人设时按变化投递一次')
  } finally {
    renameSync(skeleton + '.bak', skeleton)
  }
  learningRuntime.replace(changeRules)
  assert.doesNotMatch((await advanceDelivery('clear fixed persona')).content[0].text, /FIXED|RULE ONLY/)
  await ledgerChange('lead', 'DELIVERY LEAD')
  const leadBefore = deliveryEvents().length
  await advanceDelivery('observe lead change')
  assert.equal(deliveryEvents().length, leadBefore, '主导变更仅供显式查询')
  await ledgerChange('shelved', 'DELIVERY PENDING REVIEW')
  const historicalLedger = readFileSync(join(dir, 'data', 'soul-ledger.jsonl'), 'utf8')
  const historicalBoundary = JSON.parse(readFileSync(join(dir, 'data', '.soul-ledger.json'), 'utf8'))
  writeFileSync(join(dir, 'data', '.soul-ledger.json'), JSON.stringify({ ...historicalBoundary, length: historicalLedger.length, prefix: createHash('sha256').update(historicalLedger).digest('hex') }))
  assert.equal(readSoulLedgerProjection(dir).items.find(row => row.entry['概要'] === 'DELIVERY PENDING REVIEW').status, 'pending-review')
  await advanceDelivery('observe historical pending')
  assert.equal(deliveryEvents().length, leadBefore, '历史待核对事项不触发投递')
  const moduleBeforePressure = loadModuleDefinition(dir)
  commitModuleDefinition(moduleBeforePressure, 'id: alice\nmodules: []\nrules: []\nmoduleConfigs:\n  soul-maintenance:\n    pressureThresholds: [0.5, 0.7, 0.9]\n')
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
      assert.equal(await deliveryService.render('alice', fresh.agent, signal), normalSelf, '水位不改变完整 SELF')
      await advanceDelivery(`pressure ${level}`)
      assert.equal(deliveryEvents().length, beforePressure, '水位变化与恢复均不主动投递')
    }
    const skeletonBeforeBudget = readFileSync(join(dir, 'data', 'SELF.src.md'), 'utf8')
    try {
      const fixedBytes = Buffer.byteLength(deliveryEvents()[0].data.content[0].text) - Buffer.byteLength(skeletonBeforeBudget)
      await variables.edit(dir, fresh.agent.session.id, { changes: { 'soul.mark': 'PREVIOUS MARK' }, expectedRevision: variables.read(dir, fresh.agent.session.id).revision }, { signal })
      assert.match((await advanceDelivery('initial mark')).content[0].text, /PREVIOUS MARK/)
      writeFileSync(join(dir, 'data', 'SELF.src.md'), 'B'.repeat(4096 - fixedBytes - 80))
      await variables.edit(dir, fresh.agent.session.id, { changes: { 'soul.mark': 'OVER BUDGET MARK' }, expectedRevision: variables.read(dir, fresh.agent.session.id).revision }, { signal })
      const budgetBaseline = await advanceDelivery('omit changed mark')
      assert.equal(budgetBaseline.source.soulDelivery.form, 'baseline')
      const body = budgetBaseline.content[0].text
      assert.ok(body.startsWith('B'.repeat(4096 - fixedBytes - 80)), '预算回退也从用户正文开始')
      assert.match(body, /模块全量快照[\s\S]*moduleId.*alice/, '放不下逐项撤销时标明本模块全量状态')
      assert.ok(Buffer.byteLength(body) <= 4096)
      assert.doesNotMatch(body, /OVER BUDGET MARK|PREVIOUS MARK/)
      writeFileSync(skeleton, 'B'.repeat(4096 - fixedBytes - 120))
      assert.match((await deliveryService.renderChanges('alice', fresh.agent, signal)).text, /OVER BUDGET MARK/, '最后一项能放下时不为省略说明留位')
    } finally {
      writeFileSync(join(dir, 'data', 'SELF.src.md'), skeletonBeforeBudget)
      await variables.edit(dir, fresh.agent.session.id, { changes: { 'soul.mark': null }, expectedRevision: variables.read(dir, fresh.agent.session.id).revision }, { signal })
    }
    const cleared = await advanceDelivery('clear omitted mark')
    assert.equal(cleared.source.soulDelivery.form, 'baseline')
    assert.match(cleared.content[0].text, /模块全量快照[\s\S]*moduleId.*alice/)
    assert.equal(await deliveryService.renderChanges('alice', fresh.agent, signal), null)
  } finally {
    fresh.agent.session.requestHeader = requestHeader
    fresh.agent.session.requestContext = requestContext
    commitModuleDefinition(loadModuleDefinition(dir), moduleBeforePressure.text)
  }
  const startUpdates = deliveryEvents().length
  for (const [index, mark] of ['DELTA MARK A', 'DELTA MARK B', 'DELTA MARK A', null].entries()) {
    const state = variables.read(dir, fresh.agent.session.id)
    await variables.edit(dir, fresh.agent.session.id, { changes: { 'soul.mark': mark }, expectedRevision: state.revision }, { signal })
    const before = deliveryEvents().length
    fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: `mark transition ${index}` }], source: { kind: 'user' } }), 'next-turn', true)
    await fresh.agent.whenIdle()
    assert.equal(deliveryEvents().length, before + 1, '每次状态变化均正式接纳，包括A→B→A和清空')
    const changed = JSON.stringify(deliveryEvents().at(-1).data.content)
    assert.doesNotMatch(changed, /USER SKELETON|Keep answers concise/, '状态变化仅投递差量，不重发身份或未变化学习')
    if (mark) assert.ok(changed.includes(mark), '新状态正文进入已接纳来源消息')
    else {
      assert.doesNotMatch(changed, /DELTA MARK A|DELTA MARK B/, '清空只撤销贡献，不回显旧状态正文')
      const priorTag = JSON.stringify(deliveryEvents().at(-2).data.content).match(/\[贡献 ([a-f0-9]{64})\]/)[1]
      assert.equal(deliveryEvents().at(-1).data.content[0].text, `[贡献 ${priorTag}] 已失效。`, '清空只撤销此前公开标识的贡献')
    }
    const delivered = deliveryEvents().at(-1).data
    const received = primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))
    assert.deepEqual(received?.content, delivered.content, '每次差量实际模型请求与接纳正文一致')
  }
  const [originalUpdate, middleUpdate] = deliveryEvents().slice(startUpdates)
  assert.equal(originalUpdate.data.source.soulDelivery.form, 'update')
  const { source: originalSource, content: originalContent } = originalUpdate.data
  fresh.agent.session.append('user/message', createUserMessage({
    source: { ...originalSource, soulDelivery: { ...originalSource.soulDelivery, sessionId: originalSource.sessionId } },
    content: originalContent,
  }), { surfaceOp: { op: 'replace', startSeq: originalUpdate.seq, endSeq: originalUpdate.seq }, sourceEventSeqs: [originalUpdate.seq] })
  assert.equal(await deliveryService.renderChanges('alice', fresh.agent, signal), null, '原位替换为等价旧版消息不打乱可见顺序')
  for (const target of ['middle-update', 'baseline-body', 'wrong-predecessor']) {
    const replaced = target === 'middle-update' ? middleUpdate : deliveryEvents().at(-1)
    const replacement = target === 'wrong-predecessor'
      ? createUserMessage({ source: { ...replaced.data.source, soulDelivery: { ...replaced.data.source.soulDelivery, form: 'update', previous: '0'.repeat(64) } }, content: replaced.data.content })
      : createUserMessage({ source: replaced.data.source, content: [{ type: 'text', text: 'replacement retains source but not delivery body' }] })
    fresh.agent.session.append('user/message', replacement, {
      surfaceOp: { op: 'replace', startSeq: replaced.seq, endSeq: replaced.seq }, sourceEventSeqs: [replaced.seq],
    })
    const before = deliveryEvents().length
    fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: `recover ${target}` }], source: { kind: 'user' } }), 'next-turn', true)
    await fresh.agent.whenIdle()
    assert.equal(deliveryEvents().length, before + 1, '移出链中段或改写基线正文后补一份当前基线')
    const recovered = deliveryEvents().at(-1).data
    assert.equal(recovered.source.soulDelivery.form, 'baseline')
    assert.match(recovered.content[0].text, /^USER SKELETON/, '重建基线从用户正文开始')
    assert.deepEqual(primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))?.content, recovered.content, '恢复基线进入下一次真实模型请求')
  }
  const priorSession = fresh.agent.session
  learningRuntime.dispose()
  await fresh.dispose()
  fresh = await root.agents.resume({ resumeSessionId: priorSession.id, agentOptions: { provider: 'fixture', model: 'normal' } })
  handles.push(fresh)
  assert.notEqual(fresh.agent.session, priorSession, '真实工厂从日志重建Session对象')
  assert.equal(await deliveryService.renderChanges('alice', fresh.agent, signal), null, '重建后从真实可见接纳链恢复，不依赖进程缓存')
  learningRuntime = createRuleRuntime(fresh.agent.ctx, { agent: fresh.agent, warnOnce: message => { throw new Error(message) } })
  learningRuntime.replace(learningRules)
  deliveryRetrieval.status = retrievalStatus
  const recordsBeforeDisable = (await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.records(dir, agent.session.id)))
  await manage({ action: 'disable' })
  const pausedLoads = evidenceLoads
  assert.deepEqual((await lookup({ action: 'recall', query: 'concise' }, 'soul_ledger', fresh.agent)).entries.map(row => row.id), [learned.id])
  assert.match(await self(), /Keep answers concise/, '暂停记录不撤回已确认的学习贡献')
  assert.equal(evidenceLoads, pausedLoads, '暂停时查正式记忆和装配不读取历史会话')
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: fresh.agent.session.id }], undefined, () => owner.learning(dir, fresh.agent.session.id, true))).find(row => row.id === learned.id).text, 'Keep answers concise')
  assert.deepEqual((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.records(dir, agent.session.id))), recordsBeforeDisable, '暂停保留正式原文及历史查询')
  await manage({ action: 'enable' })
  assert.match(await self(), /Keep answers concise/, '恢复记录后仍能使用有效学习')
  await manage({ action: 'learning-withdraw', sourceId: learned.id })
  assert.doesNotMatch(await self(), /Keep answers concise/)
  const withdrawnCore = await deliveryService.renderChanges('alice', fresh.agent, signal)
  assert.match(withdrawnCore.text, /已失效/)
  assert.doesNotMatch(withdrawnCore.text, /Keep answers concise/)
  assert.equal(first.value.derived.state, 'pending')
  const id = first.value.reference.entryId
  await send(message)
  assert.equal((await call()).isError, false)
  assert.equal(readSoulLedgerProjection(dir).total, 3)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.records(dir, agent.session.id)))[0].entryId, id)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).histories.some(row => row.sessionId === agent.session.id && row.seqs.includes(agent.session.snapshotEvents().find(event => event.type === 'user/message').seq)), false)
  await send(createUserMessage({ content: [{ type: 'text', text: 'AUTOMATIC FOLLOWUP' }], source: { kind: 'agent-message' } }))
  assert.equal(owner.participant(dir, agent.session.id).rootMessageId, message.id)
  failDerived = true
  const partial = await call('partial-operation')
  assert.equal(partial.value.persisted, true)
  assert.equal(partial.value.derived.state, 'failed')
  assert.deepEqual((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.recording(dir, agent.session.id))), { persisted: 4, pending: 3, derivedFailed: 1 })
  await send(createUserMessage({ content: [{ type: 'text', text: 'resume registration' }], source: { kind: 'user' } }))
  assert.deepEqual(await owner.withMemory([{ directory: dir, sessionId: agent.session.id }], signal, failedCounts),
    { persisted: 4, pending: 4, derivedFailed: 0 }, '同源后续写入的登记失败也须在下一次观察时恢复')
  await owner.dispose()
  const beforeReopenLoads = evidenceLoads
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  assert.equal(evidenceLoads, beforeReopenLoads, '冷启动只按账本元数据恢复，不加载历史正文')
  assert.throws(() => owner.records(dir, agent.session.id), /未准备/, '同步冷读明确不可用')
  const persistedBeforeCancel = owner.status(dir).binding.records
  let releaseEvidence, evidenceStarted
  const evidenceHeld = new Promise(resolve => { releaseEvidence = resolve })
  const evidenceLoading = new Promise(resolve => { evidenceStarted = resolve })
  evidenceObservation = async () => { evidenceStarted(); await evidenceHeld }
  const cancelledEvidence = new AbortController()
  let lateConsumer = false
  const cancelledPreparation = owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], cancelledEvidence.signal, () => { lateConsumer = true })
  await evidenceLoading
  cancelledEvidence.abort(new Error('fixture evidence cancelled'))
  await assert.rejects(cancelledPreparation, /fixture evidence cancelled/)
  evidenceObservation = undefined; releaseEvidence()
  assert.equal(lateConsumer, false, '取消无需等待不可中断历史读取，迟到不进入消费')
  assert.deepEqual(owner.status(dir).binding.records, persistedBeforeCancel, '取消不能删除记录或清理pending')
  evidenceObservation = async () => { throw new Error('fixture unavailable history') }
  await assert.rejects(owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, () => owner.records(dir, agent.session.id)), /fixture unavailable history/)
  evidenceObservation = undefined
  assert.deepEqual(owner.status(dir).binding.records, persistedBeforeCancel, '装载失败保留合法登记与pending')
  await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, async () => {
    let releaseShared, startedShared
    const held = new Promise(resolve => { releaseShared = resolve })
    const started = new Promise(resolve => { startedShared = resolve })
    let loads = 0
    evidenceObservation = async () => { loads++; startedShared(); await held }
    const cancel = new AbortController()
    const first = owner.readEvidence(agent.session.id, cancel.signal)
    const second = owner.readEvidence(agent.session.id)
    await started
    cancel.abort(new Error('one consumer cancelled'))
    await assert.rejects(first, /one consumer cancelled/)
    releaseShared()
    assert.equal((await second).id, agent.session.id)
    assert.equal(loads, 1, '共享历史装载，单消费者取消不影响另一个消费者')
    evidenceObservation = undefined
  })
  let firstReady, secondReady
  const firstEntered = new Promise(resolve => { firstReady = resolve })
  const secondEntered = new Promise(resolve => { secondReady = resolve })
  await Promise.all([
    owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, async () => {
      firstReady(); await secondEntered
      assert.equal(owner.records(dir, agent.session.id).length, 4)
      const nestedCancel = new AbortController()
      let enteredNested, releaseNested, checkedNested
      const nestedEntered = new Promise(resolve => { enteredNested = resolve })
      const nestedGate = new Promise(resolve => { releaseNested = resolve })
      const nestedChecked = new Promise(resolve => { checkedNested = resolve })
      const nested = owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], nestedCancel.signal, async () => {
        enteredNested(); await nestedGate
        const outcomes = await Promise.allSettled([
          Promise.resolve().then(() => owner.records(dir, agent.session.id)),
          owner.readEvidence(agent.session.id),
        ])
        checkedNested(outcomes.map(result => result.status))
      })
      await nestedEntered
      nestedCancel.abort(new Error('nested cancelled'))
      await assert.rejects(nested, /nested cancelled/)
      const loadsBeforeLate = evidenceLoads
      releaseNested()
      assert.deepEqual(await nestedChecked, ['rejected', 'rejected'], '子操作取消后迟到投影与原文读取均拒绝')
      assert.equal(evidenceLoads, loadsBeforeLate)
      assert.equal(owner.records(dir, agent.session.id).length, 4, '子取消不撤销父消费资格')
      assert.throws(() => owner.sources(dir, fresh.agent.session.id), /未准备/, '并发会话不串用证据scope')
      await assert.rejects(owner.withEvidence([{ directory: dir, sessionId: fresh.agent.session.id }], signal, () => {}), /额外材料/, '嵌套不扩张固定集合')
    }),
    owner.withEvidence([{ directory: dir, sessionId: fresh.agent.session.id }], signal, async () => {
      secondReady(); await firstEntered
      assert.equal(owner.learning(dir, fresh.agent.session.id, true)[0].state, 'withdrawn', '冷重读不恢复已撤回学习')
      assert.throws(() => owner.records(dir, agent.session.id), /未准备/)
    }),
  ])
  const retiringOwner = owner
  let releaseRetired, retiredReady, retiredChecked
  const retirementGate = new Promise(resolve => { releaseRetired = resolve })
  const retirementReady = new Promise(resolve => { retiredReady = resolve })
  const retirementChecked = new Promise(resolve => { retiredChecked = resolve })
  const retirement = retiringOwner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, async () => {
    retiredReady(); await retirementGate
    assert.throws(() => retiringOwner.records(dir, agent.session.id), /释放/)
    retiredChecked()
  })
  await retirementReady
  const retirementRejected = assert.rejects(retirement, /释放/)
  await owner.dispose()
  await retirementRejected
  releaseRetired(); await retirementChecked
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.records(dir, agent.session.id))).length, 4, 'seed无需session/event即可恢复对账')
  assert.equal(readSoulLedgerProjection(dir).total, 4)
  const publication = { expectedRevision: owner.status(dir).consolidationRevision, text: 'Authoritative project decision in detail.', refs: (await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.records(dir, agent.session.id))).map(row => row.entryId) }
  const consolidate = async (request, expectError = false) => {
    const result = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'publish', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'consolidate', ...request }) }] })).results[0].result
    assert.equal(result.isError, expectError, JSON.stringify(result))
    return expectError ? result : result.value.publication
  }
  const callsBeforePublication = modelCalls
  const loadsBeforeStatus = evidenceLoads
  const statusResult = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'publication-status', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'status' }) }] })).results[0].result
  assert.equal(statusResult.isError, false, JSON.stringify(statusResult))
  assert.equal(evidenceLoads, loadsBeforeStatus, '查询记忆状态不打开历史会话')
  assert.equal(statusResult.value.knowledge.binding, undefined, '默认状态不向模型发送整份绑定')
  assert.equal(statusResult.value.recording.persisted, 4)
  const pending = (options = {}, from = agent) => lookup({ action: 'pending', ...options }, 'manage_soul', from)
  const page = await pending({ limit: 2 })
  assert.equal(page.total, 4)
  assert.equal(page.entries.length, 2)
  assert.equal(page.consolidationRevision, publication.expectedRevision)
  const more = await pending({ limit: 2, cursor: page.nextCursor })
  assert.equal(more.nextCursor, undefined)
  const listed = [...page.entries, ...more.entries]
  assert.deepEqual(listed.map(row => row.entryId), publication.refs)
  assert.equal(listed.find(row => row.entryId === first.value.reference.entryId).summary, 'project decision')
  assert.equal(evidenceLoads, loadsBeforeStatus, '待整理清单不打开历史会话')
  for (const options of [{ limit: 0 }, { limit: 51 }, { cursor: page.nextCursor }, { refs: [] }]) {
    assert.equal((await runLookup({ action: 'pending', ...options }, 'manage_soul')).isError, true)
  }
  assert.equal(statusResult.value.assistedConsolidation?.state, 'idle')
  assert.equal(statusResult.value.assistedConsolidation.budget.attempts.length, 0)
  const toolEvent = agent.session.append({ type: 'tool/result', data: { id: 'publication-status', result: statusResult } })
  const unchangedControl = owner.control(dir)
  await owner.observe(dir, agent.session.id, toolEvent.seq)
  assert.doesNotThrow(unchangedControl, 'cursor和无关自动历史不失效控制凭据')
  assert.equal(owner.status(dir).consolidationRevision, statusResult.value.knowledge.consolidationRevision, '工具结果不改变生成前整理依赖版本')
  const oldPublication = { ...publication, refs: [publication.refs[0]], text: 'Previous authoritative decision.' }
  const ledgerBeforeChange = readFileSync(join(dir, 'data', 'soul-ledger.jsonl'), 'utf8')
  learningObservation = async () => writeFileSync(join(dir, 'data', 'soul-ledger.jsonl'), ledgerBeforeChange.replace('project decision', 'replaced decision'))
  try { await consolidate(oldPublication, true) }
  finally { writeFileSync(join(dir, 'data', 'soul-ledger.jsonl'), ledgerBeforeChange) }
  const firstBatch = await consolidate(oldPublication)
  assert.equal(firstBatch.state, 'published')
  assert.equal(firstBatch.processed, 1)
  assert.equal(firstBatch.remaining, 3)
  assert.equal((await runLookup({ action: 'pending', limit: 2, cursor: page.nextCursor }, 'manage_soul')).isError, true)
  assert.equal((await consolidate(oldPublication)).processed, 0, '重复回执不重复计入进度')
  publication.expectedRevision = firstBatch.consolidationRevision
  const missed = await consolidate({ ...oldPublication, expectedRevision: publication.expectedRevision })
  assert.equal(missed.state, 'no-work')
  assert.equal(missed.remaining, 3)
  const checkSelected = owner.control(dir, agent.session.id)
  const independent = owner.status(dir).binding.histories.find(row => row.sessionId === fresh.agent.session.id && row.automatic)
  const duringWrites = []
  onConflict = () => {
    const usable = id => { try { checkSelected([id]); return true } catch { return false } }
    duringWrites.push([usable(first.value.reference.sourceId), usable(independent.id)])
  }
  replacedSeq = first.value.reference.seq
  replaceAfterLoads = 2
  await consolidate(publication, true)
  onConflict = undefined
  assert.deepEqual(duringWrites.at(-1), [false, true])
  assert.throws(() => checkSelected([first.value.reference.sourceId]))
  assert.doesNotThrow(() => checkSelected([independent.id]))
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.length, 0, '最后一次await期间来源变化同时停用既有派生版本')
  await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => {
    const records = owner.records(dir, agent.session.id)
    assert.ok(records.length > 0, '来源事件替换不撤销无关正式记录')
    assert.equal(records.some(row => row.sessionId === first.value.reference.sessionId && row.seq === replacedSeq), false, '替换事件自己的记录立即失效')
    assert.ok(owner.learning(dir, agent.session.id, true).some(row => row.inactiveReason), '选中事件替换遮蔽依赖学习正文')
  })
  replaceEvidence = false
  failPublication = true
  const failedPublication = await consolidate(publication)
  assert.equal(failedPublication.state, 'candidate')
  assert.deepEqual((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.map(row => row.content), [oldPublication.text])
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.recording(dir, agent.session.id))).pending, 3)
  assert.equal((await consolidate(publication)).state, 'published')
  await memoryRead(() => assert.equal(owner.sources(dir, fresh.agent.session.id).documents.at(-1).content, publication.text))
  const publicationHit = (await lookup({ action: 'recall', query: publication.text })).entries[0]
  assert.equal(publicationHit.type, 'publication')
  const publicationDetail = await lookup({ action: 'detail', targetId: publicationHit.id })
  assert.equal((await lookup({ reference: publicationDetail.reference }, 'open_reference')).content, publication.text)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.at(-1).content, publication.text)
  await manage({ action: 'disable' })
  assert.equal((await lookup({ action: 'recall', query: publication.text }, 'soul_ledger', fresh.agent)).entries[0].id, publicationHit.id, '暂停保留跨会话摘要')
  assert.equal((await lookup({ reference: publicationDetail.reference }, 'open_reference')).content, publication.text)
  assert.ok((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).histories.length, '暂停保留合法历史查询')
  await manage({ action: 'enable' })
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.at(-1).content, publication.text)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.recording(dir, agent.session.id))).pending, 0)
  assert.equal((await consolidate(publication)).state, 'published')
  const publishedPath = 'data/.soul/memory/' + (await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.at(-1).path
  assert.equal(readFileSync(join(dir, publishedPath), 'utf8'), publication.text)
  assert.equal((await runLookup({ path: publishedPath }, 'module_read')).isError, true, '共享记忆摘要只能走授权检索')
  assert.equal(modelCalls, callsBeforePublication, '不可用状态查询和直接整理不额外调用模型')
  const denyPublication = permissionsFor(agent, { memory: 'none', evidence: 'none' })
  assert.equal((await runLookup({ action: 'pending' }, 'manage_soul')).isError, true)
  try {
    assert.equal((await runLookup({ path: publishedPath }, 'module_read')).isError, true)
    assert.deepEqual((await lookup({ query: publication.text }, 'search_sources')).hits, [])
    assert.equal((await runLookup({ reference: publicationDetail.reference }, 'open_reference')).isError, true)
    assert.doesNotMatch(JSON.stringify(await lookup({ action: 'status' }, 'manage_soul')), /Authoritative project decision/)
  } finally { denyPublication.dispose() }
  const searchLoads = new Map()
  evidenceObservation = async sessionId => {
    const count = (searchLoads.get(sessionId) ?? 0) + 1
    searchLoads.set(sessionId, count)
    if (sessionId !== agent.session.id && count === 1) replaceEvidence = true
  }
  try {
    const changedDuringSearch = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'changed-publication-search', name: 'search_sources', arguments: JSON.stringify({ moduleId: 'alice', query: publication.text }) }] })).results[0].result
    assert.equal(replaceEvidence, true, '读取后一个会话时替换先前派生来源原文')
    assert.equal(changedDuringSearch.isError, true, '检索返回前拒绝原文已变化的派生正文')
  } finally { evidenceObservation = undefined; replaceEvidence = false }
  replaceEvidence = true
  const staleRead = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'stale-publication-read', name: 'module_read', arguments: JSON.stringify({ moduleId: 'alice', path: publishedPath }) }] })).results[0].result
  assert.equal(staleRead.isError, true, '普通文件工具不能读取失效派生正文')
  await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => {})
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.length, 0, '持久历史重新加载后拒绝旧派生正文')
  await memoryRead(() => assert.equal(owner.sources(dir, fresh.agent.session.id).documents.length, 0, '已查明的版本冲突不能通过共享记忆绕过'))
  await owner.dispose()
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  await memoryRead(() => assert.deepEqual(owner.publications(dir, fresh.agent.session.id), [], '重启后仍隔离冲突来源'))
  replaceEvidence = false
  await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => {})
  await memoryRead(() => assert.equal(owner.publications(dir, fresh.agent.session.id).at(-1).content, publication.text, '复核恢复后重新可见'))
  const beforeRevoke = owner.status(dir, agent.session.id)
  const revokedControl = owner.control(dir)
  assert.equal(beforeRevoke.binding.histories.find(row => row.id === first.value.reference.sourceId).automatic, true)
  await manage({ action: 'revoke', sourceId: first.value.reference.sourceId })
  assert.deepEqual((await lookup({ action: 'recall', query: publication.text })).entries, [])
  assert.equal((await open(detail.reference)).isError, true)
  assert.equal((await open(publicationDetail.reference)).isError, true)
  assert.throws(revokedControl, /版本已变化/, '撤权立即失效已获取的控制凭据')
  assert.notEqual(owner.status(dir, agent.session.id).revision, beforeRevoke.revision, '自动历史撤权仍刷新控制版本')
  assert.notEqual(owner.status(dir).learningRevision, beforeRevoke.learningRevision, '撤权使旧学习依赖失效')
  assert.notEqual(owner.status(dir).consolidationRevision, beforeRevoke.consolidationRevision, '撤权使旧整理依赖失效')
  const staleRevoke = await command({ action: 'enable', expectedRevision: beforeRevoke.revision })
  assert.equal(staleRevoke.kind, 'error')
  assert.match(staleRevoke.text, /版本冲突/)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.sources(dir, agent.session.id))).documents.length, 0, '撤权立即停用混合派生正文')
  await send(createUserMessage({ content: [{ type: 'text', text: 'unrelated new decision' }], source: { kind: 'user' } }))
  assert.equal((await call('after-single-revoke')).isError, false)
  assert.equal(readSoulLedgerProjection(dir).total, 5, '单项撤权不阻断无关新材料')
  await send(createUserMessage({ content: [{ type: 'text', text: '长期反馈：使用中文回答' }], source: { kind: 'user' } }))
  const feedback = await call('explicit-feedback')
  const propose = async args => {
    const status = (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'learning-status', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'status' }) }] })).results[0].result
    assert.equal(status.isError, false, JSON.stringify(status))
    const event = agent.session.append({ type: 'tool/result', data: { id: 'learning-status', result: status } })
    await owner.observe(dir, agent.session.id, event.seq)
    return (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'learn-feedback', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'learn', expectedRevision: status.value.knowledge.learningRevision, ...args }) }] })).results[0].result
  }
  const adopted = await propose({ text: '长期反馈：使用中文回答', layer: 'expression', basis: 'explicit-long-term', ref: feedback.value.reference.entryId })
  assert.equal(adopted.isError, false, JSON.stringify(adopted))
  assert.equal(adopted.value.learning.state, 'adopted')
  const activeLearning = () => memoryRead(() => owner.learning(dir, fresh.agent.session.id).map(row => row.text).join('\n'))
  assert.match(await activeLearning(), /使用中文回答/)
  assert.doesNotMatch(await self(), /使用中文回答/, '普通学习可查阅但不自动投递')
  const interruptLearning = async (target, ref) => {
    const entered = Promise.withResolvers(), released = Promise.withResolvers()
    const expectedRevision = owner.status(dir).learningRevision
    // 首次读取是队列外预加载，在队列内复核同一来源时才插入新消息。
    let reads = 0
    evidenceObservation = async id => {
      if (id !== target.session.id || ++reads !== 2) return
      entered.resolve(); await released.promise
    }
    const pending = root.tools.execute({ agent: target, signal, calls: [{ type: 'tool-call', id: 'stale-learning', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'learn', expectedRevision, text: '迟到学习不得生效', layer: 'expression', basis: 'explicit-long-term', ref }) }] })
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('学习必须经过真实来源读取'))])
      const input = createUserMessage({ content: [{ type: 'text', text: '纠正：今后先解释原因，再给操作步骤。' }], source: { kind: 'user' } })
      agent.send(input, 'next-turn', true)
      await agent.whenIdle()
      assert.ok(agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === input.id), '学习读取未结束时真实新输入已可处理')
      assert.equal(owner.status(dir).learningRevision, expectedRevision, '观察排队期间不能只靠学习版本识别新输入')
    } finally { evidenceObservation = undefined; released.resolve() }
    const result = (await pending).results[0].result
    assert.equal(result.isError, true, '根会话的新真实输入必须阻止迟到学习提交')
    assert.equal((await owner.withEvidence([{ directory: dir, sessionId: target.session.id }], undefined, () => owner.learning(dir, target.session.id, true))).some(row => row.text === '迟到学习不得生效'), false, '迟到候选不能持久化')
    await owner.observe(dir, agent.session.id)
  }
  await interruptLearning(agent, feedback.value.reference.entryId)
  const beforeNewInput = owner.status(dir)
  await send(createUserMessage({ content: [{ type: 'text', text: '今后规划维修时，先核对零件到货日期，再承诺安装时间。这是长期习惯，绝非只限本次。' }], source: { kind: 'user' } }))
  assert.notEqual(owner.status(dir).learningRevision, beforeNewInput.learningRevision, '未登记的新用户输入也使旧学习版本失效')
  assert.notEqual(owner.status(dir).consolidationRevision, beforeNewInput.consolidationRevision, '未登记的新用户输入也使旧整理版本失效')
  await assert.rejects(owner.learn(dir, agent.session.id, { text: 'stale candidate', layer: 'core', ref: feedback.value.reference.entryId, expectedRevision: beforeNewInput.learningRevision }, signal), /版本冲突/)
  await consolidate({ ...publication, expectedRevision: beforeNewInput.consolidationRevision }, true)
  const planning = await call('planning-feedback')
  const judgment = await propose({ text: '承诺维修时间前先核实零件交期', layer: 'judgment', basis: 'explicit-long-term', ref: planning.value.reference.entryId })
  assert.equal(judgment.value.learning.state, 'adopted', '通用长期判断反馈无需逐项确认')
  const inference = { text: '维修承诺结合零件与沟通需求', layer: 'experience', basis: 'inference', ref: planning.value.reference.entryId, refs: [feedback.value.reference.entryId, planning.value.reference.entryId], assessment: { decision: 'adopt', reason: '两次独立反馈支持此项目中的沟通安排', unresolved: false, counterRefs: [] } }
  replacedSeq = planning.value.reference.seq
  replaceAfterLoads = 3
  assert.equal((await propose({ ...inference, text: '在途证据不可采纳' })).isError, true, '最后一次await替换先前证据时拒绝提交')
  replaceEvidence = false
  await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => {})
  const inferred = await propose(inference)
  assert.equal(inferred.isError, false, JSON.stringify(inferred))
  assert.equal(inferred.value.learning.state, 'adopted')
  assert.match(await activeLearning(), /维修承诺结合零件与沟通需求/, '跨目录新会话可查有效推断')
  assert.doesNotMatch(await self(), /维修承诺结合零件与沟通需求/)
  const summary = await call('same-source-summary')
  const repeated = await propose({ ...inference, text: '同源不采纳', refs: [planning.value.reference.entryId, summary.value.reference.entryId] })
  assert.equal(repeated.value.learning.state, 'candidate')
  const contradicted = await propose({ ...inference, text: '反证未解不采纳', assessment: { ...inference.assessment, unresolved: true, counterRefs: [feedback.value.reference.entryId] } })
  assert.equal(contradicted.value.learning.state, 'candidate')
  await send(createUserMessage({ content: [{ type: 'text', text: 'I always prefer concise answers, but not this time: explain every detail.' }], source: { kind: 'user' } }))
  const temporary = await call('temporary-exception')
  const exception = await propose({ text: 'Explain every detail', layer: 'expression', basis: 'explicit-long-term', ref: temporary.value.reference.entryId })
  assert.equal(exception.value.learning.state, 'candidate', '当前回合例外不能因出现长期偏好而被采纳')
  const replacement = await propose({ text: 'Use detailed answers', layer: 'expression', ref: feedback.value.reference.entryId, previous: adopted.value.learning.id })
  await manage({ action: 'learning-confirm', sourceId: replacement.value.learning.id })
  assert.match(await activeLearning(), /Use detailed answers/)
  assert.doesNotMatch(await self(), /Use detailed answers/, '已确认的普通学习仍按需查阅')
  assert.equal(await learningValue(), '', '模板运行值排除普通学习')
  const dependent = await propose({ text: 'dependent replacement', layer: 'expression', ref: planning.value.reference.entryId, previous: replacement.value.learning.id })
  await manage({ action: 'learning-confirm', sourceId: dependent.value.learning.id })
  await manage({ action: 'learning-withdraw', sourceId: replacement.value.learning.id })
  assert.match(await activeLearning(), /使用中文回答/, '单项撤回恢复有效前项')
  assert.doesNotMatch(await activeLearning(), /dependent replacement/, '撤回中间条目同步停用后续依赖')
  assert.match(await activeLearning(), /承诺维修时间前先核实零件交期/, '单项撤回保留无关判断学习')
  await manage({ action: 'revoke', sourceId: feedback.value.reference.sourceId })
  assert.doesNotMatch(await activeLearning(), /维修承诺结合零件与沟通需求/, '必要根撤权后停用推断')
  assert.doesNotMatch(await activeLearning(), /使用中文回答|Use detailed answers/, '撤权后立即停止使用')
  assert.match(await activeLearning(), /承诺维修时间前先核实零件交期/)
  const audit = await owner.manage(dir, { moduleId: 'alice', action: 'learning-list' }, agent.session.id, signal)
  const withdrawnSource = audit.learning.find(row => row.id === adopted.value.learning.id)
  assert.ok(withdrawnSource.inactiveReason, '来源失效后保留审阅元信息')
  assert.doesNotMatch(withdrawnSource.text, /使用中文回答/, '审计不回放撤权正文')
  await send(createUserMessage({ content: [{ type: 'text', text: '保留本轮最小交接' }], source: { kind: 'user' } }))
  const handoffTool = async (id, args) => (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id, name: 'soul_ledger', arguments: JSON.stringify({ moduleId: 'alice', ...args }) }] })).results[0].result
  const shelved = await handoffTool('handoff-open', { action: 'append', type: 'shelved', text: '刷新验证仍待运行' })
  const handoff = await handoffTool('handoff-container', { action: 'append', type: 'container', text: '交接：下一步核对刷新日志', ref: 'logs/refresh.log' })
  assert.equal(shelved.isError, false, JSON.stringify(shelved))
  assert.equal(handoff.isError, false, JSON.stringify(handoff))
  const privateMemory = /刷新验证仍待运行|交接：下一步核对刷新日志|logs\/refresh\.log|承诺维修时间前先核实零件交期|DELIVERY LEAD|DELIVERY PENDING REVIEW/
  assert.doesNotMatch(await self(), privateMemory, '旧版 SELF 不投递普通记忆')
  const receiver = await root.agents.create({ sessionId: 'handoff-receiver', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: home } })
  handles.push(receiver)
  await deliveryService.attached('alice', receiver.agent, -1)
  const receiverRules = createRuleRuntime(receiver.agent.ctx, { agent: receiver.agent })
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
  mkdirSync(join(home, 'other-project'))
  const otherProject = await root.agents.create({ sessionId: 'other-project', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: join(home, 'other-project') } })
  handles.push(otherProject)
  otherProject.agent.send(createUserMessage({ content: [{ type: 'text', text: 'new workspace' }], source: { kind: 'user' } }), 'next-turn', true)
  await otherProject.agent.whenIdle()
  await owner.observe(dir, otherProject.agent.session.id)
  assert.equal(owner.status(dir, otherProject.agent.session.id).continuity.participating, true)
  const startCount = Number(overview(otherProject.agent.session.id).value)
  assert.equal(overview(agent.session.id).value, String(startCount))
  const pendingChanges = []
  const unsubscribeOverview = activities.subscribe(agent.session.id, event => pendingChanges.push(event.items.find(item => item.producerId === 'soul-overview')?.value))
  const crossRecord = await lookup({ action: 'append', type: 'fact', text: 'second project fact' }, 'soul_ledger', otherProject.agent)
  assert.equal(pendingChanges.at(-1), String(startCount + 1))
  assert.equal(overview(otherProject.agent.session.id).value, String(startCount + 1))
  assert.deepEqual(overview(otherProject.agent.session.id).navigate, { kind: 'soul-organize', moduleId: 'alice' })
  assert.deepEqual((await lookup({ action: 'recall', query: '承诺维修时间前先核实零件交期' }, 'soul_ledger', otherProject.agent)).entries.map(row => row.id), [judgment.value.learning.id])
  const crossRefs = [crossRecord.reference.entryId, planning.value.reference.entryId]
  const shared = await lookup({ action: 'consolidate', refs: crossRefs, text: '跨项目整理验证', expectedRevision: owner.status(dir).consolidationRevision }, 'manage_soul', otherProject.agent)
  assert.equal(shared.publication.state, 'published')
  assert.equal(pendingChanges.at(-1), String(startCount - 1))
  unsubscribeOverview()
  assert.equal((await lookup({ action: 'recall', query: '跨项目整理验证' })).entries[0].id, shared.publication.candidateId)
  t.after(retrieval.mount(otherProject.agent.ctx, { paths: [], sessions: [] }, { agent: otherProject.agent, sourceModuleId: 'alice', sourceModuleDir: dir }))
  assert.deepEqual((await lookup({ query: 'PUBLIC ASSISTANT MARKER' }, 'search_sources', otherProject.agent)).hits, [])
  const crossDetail = await lookup({ action: 'detail', targetId: handoff.value.reference.entryId }, 'soul_ledger', otherProject.agent)
  assert.ok((await lookup({ reference: crossDetail.reference }, 'open_reference', otherProject.agent)).content)
  const resumed = await lookup({ action: 'resume' }, 'soul_ledger', fresh.agent)
  assert.ok(Buffer.byteLength(JSON.stringify(resumed)) <= 1024)
  assert.ok(resumed.entries.some(row => row.id === handoff.value.reference.entryId))
  assert.deepEqual((await lookup({ action: 'resume' }, 'soul_ledger', otherProject.agent)).entries, resumed.entries)
  const otherRules = createRuleRuntime(otherProject.agent.ctx, { agent: otherProject.agent })
  t.after(() => otherRules.dispose())
  otherRules.replace([{ moduleId: 'alice', rules: compileRules([{ id: 'self', then: [{ id: 'self', kind: 'inject-text', config: { layer: 'runtime-context', strategy: 'placeholder', fill: 'soul-self' } }] }], { moduleId: 'alice' }) }])
  const otherContext = { agent: otherProject.agent, scope: scopeOf(otherProject.agent.ctx), signal }
  const otherTools = ToolStep.capture(otherProject.agent.ctx.tools, otherProject.agent)
  assert.doesNotMatch(JSON.stringify(await otherProject.agent.ctx.systemPrompt.assemble({ ...otherContext, toolStep: otherTools })), /刷新验证仍待运行|交接：下一步核对刷新日志/, '未主动查询时，另一会话的 SELF 不自动注入交接')
  assert.doesNotMatch((await deliveryService.renderChanges('alice', otherProject.agent, signal)).text, /刷新验证仍待运行|交接：下一步核对刷新日志/)
  learningRuntime.replace(changeRules)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'open task baseline' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  const openBody = deliveryEvents().map(event => event.data.content.map(part => part.text).join('')).join('\n')
  assert.doesNotMatch(openBody, privateMemory)
  const beforeClose = deliveryEvents().length
  await send(createUserMessage({ content: [{ type: 'text', text: 'confirm resolution' }], source: { kind: 'user' } }))
  const closed = await handoffTool('handoff-close', { action: 'close', targetId: shelved.value.reference.entryId, outcome: 'completed', reason: '验证已经完成' })
  assert.equal(closed.isError, false, JSON.stringify(closed))
  const repeatClose = { action: 'close', targetId: shelved.value.reference.entryId, outcome: 'completed', reason: '重复确认' }
  assert.equal((await handoffTool('authorized-replay', repeatClose)).isError, false)
  await manage({ action: 'revoke', sourceId: closed.value.reference.sourceId })
  await send(createUserMessage({ content: [{ type: 'text', text: 'verify replay permission' }], source: { kind: 'user' } }))
  const revokedReplay = await handoffTool('revoked-replay', repeatClose)
  assert.equal(revokedReplay.isError, true, '收口目标仍可见时也不能取回已撤权的收口内容')
  assert.doesNotMatch(JSON.stringify(revokedReplay), /验证已经完成/)
  fresh.agent.send(createUserMessage({ content: [{ type: 'text', text: 'closed task transition' }], source: { kind: 'user' } }), 'next-turn', true)
  await fresh.agent.whenIdle()
  assert.equal(deliveryEvents().length, beforeClose, '未投递事项收口不产生通知')
  assert.deepEqual(primaryRequests.at(-1).findLast(message => isDeliverySource(message.source))?.content, deliveryEvents().at(-1).data.content)
  learningRuntime.replace(learningRules)
  assert.doesNotMatch(await self(), /刷新验证仍待运行/, '已收口事项不能在新会话重新打开')
  await manage({ action: 'disable' })
  assert.doesNotMatch(await self(), /交接：下一步核对刷新日志/, '暂停不改变交接按需读取的方式')
  const resumePaused = () => lookup({ action: 'resume' }, 'soul_ledger', otherProject.agent)
  assert.ok((await resumePaused()).entries.some(row => row.id === handoff.value.reference.entryId))
  await manage({ action: 'revoke', sourceId: handoff.value.reference.sourceId })
  assert.equal((await resumePaused()).entries.some(row => row.id === handoff.value.reference.entryId), false, '暂停期间撤权立即生效')
  await manage({ action: 'enable' })
  assert.doesNotMatch(await self(), /交接：下一步核对刷新日志/, '撤权后下一次装配停止交接贡献')
  assert.deepEqual(await receive('after revocation'), baseline, '未投递交接撤权不产生通知')
  await send(createUserMessage({ content: [{ type: 'text', text: '排查刷新失败' }], source: { kind: 'user' } }))
  const { renderSoulSelf } = await import('../../src/host/soul-self.ts')
  const budgeted = renderSoulSelf(dir, fresh.agent, signal, 12288, undefined, ['- [open] ' + '交接'.repeat(8192)], undefined, Array.from({ length: 3 }, () => ({ text: '学'.repeat(2048), protected: false })))
  assert.ok(Buffer.byteLength(budgeted) <= 12288)
  assert.doesNotMatch(budgeted, /学{2,}/)
  assert.match(budgeted, /未注入其余状态/, '省略说明计入显式配置的总预算')
  const auxiliaryRules = createRuleRuntime(agent.ctx, { agent })
  t.after(() => auxiliaryRules.dispose())
  auxiliaryRules.replace([{ moduleId: 'alice', rules: compileRules([{ id: 'ordinary-stream-actions', then: [
    { id: 'replace', kind: 'stream-output', mode: 'replace', text: 'ordinary replacement' },
    { id: 'retry', kind: 'request-retry', text: 'ordinary retry' },
  ] }]) }])
  const dedicated = { model: { provider: 'dedicated', model: 'organizer' }, reasoningEffort: 'off' }
  let preference = dedicated
  const followShared = root.auxiliaryModel.registerPreference('soul-continuity-organize', () => preference)
  const assistTool = async action => (await root.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'assist-' + action, name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action }) }] })).results[0].result
  const assistedItems = (sessionId = agent.session.id) => activities.snapshot(sessionId).items.filter(item => item.producerId === 'soul-assisted')
  const backlogItem = sessionId => assistedItems(sessionId).find(item => item.state === 'backlog')
  const assistedItem = () => assistedItems().find(item => item.state !== 'backlog')
  const waitFor = (check, options) => t.waitFor(check, { interval: 5, ...options })
  const assistedStates = new Set()
  const prompts = createRuleRuntime(agent.ctx, { agent })
  t.after(() => prompts.dispose())
  const promptRule = (text, id = 'prompt') => ({ id, then: [{ id: 'body', kind: 'auxiliary-prompt', task: 'soul-continuity-organize', text }] })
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
    for (const item of event.items) if (item.producerId === 'soul-assisted') assistedStates.add(item.status)
    sawBacklog ||= event.items.some(item => item.producerId === 'soul-assisted' && item.state === 'backlog')
  }))
  releaseTestRetrieval()
  const writer = { agent, sourceModuleId: 'alice', sourceModuleDir: dir }
  const releaseIndex = deliveryRetrieval.mount(agent.ctx, { paths: [], sessions: [] }, writer)
  const stopWriter = maintenance.mount(agent.ctx, maintenanceConfig, writer)
  const stopOther = maintenance.mount(fresh.agent.ctx, maintenanceConfig, { ...writer, agent: fresh.agent })
  const maintenanceOf = target => activities.snapshot(target.session.id).items.find(item => item.producerId === 'soul-maintenance')
  const resolved = await agent.runMaintenance(async () => {
    const result = await handoffTool('record-result', { action: 'append', type: 'fact', text: '刷新因缓存键冲突失败，已通过隔离缓存键解决' })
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
  const { checks } = (await lookup({ action: 'check' }, 'manage_soul')).observation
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
  assert.equal(auxiliary[0].purpose, 'soul-continuity-organize')
  assert.equal(auxiliary[0].system, manualText, '手动整理仅使用当前模块的规则原文')
  assert.equal(assisted.inputTokens, Math.ceil(Buffer.byteLength(manualText + auxiliary[0].messages[0].content[0].text) / 2))
  assert.equal(auxiliary[0].maxTokens, 1024)
  assert.deepEqual(auxiliary[0].tools, [])
  const organized = JSON.parse(auxiliary[0].messages[0].content[0].text)
  const resultMaterial = organized.materials.find(row => row.ref === resolved.value.reference.entryId)
  assert.equal(resultMaterial?.record?.['概要'], '刷新因缓存键冲突失败，已通过隔离缓存键解决', '完整已记录结果必须交给辅助模型，不能只交原请求便标已处理')
  assert.equal(resultMaterial.record.by, agent.session.id)
  assert.match(JSON.stringify(resultMaterial.material), /排查刷新失败/)
  assert.doesNotMatch(JSON.stringify(resultMaterial.material), /缓存键冲突/, '用户原请求与模型记录结果分别保留来源')
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.records(dir, agent.session.id))).find(row => row.entryId === resultMaterial.ref).pending, false)
  assert.equal(assisted.budget.attempts[0].tokens, 23, '结算包含缓存读写输入')
  assert.equal(assisted.budget.attempts[0].estimated, false)
  assert.equal((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.recording(dir, agent.session.id))).pending, 0)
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
  await send(createUserMessage({ content: [{ type: 'text', text: 'new round for interruption' }], source: { kind: 'user' } }))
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
  assert.ok((await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], undefined, () => owner.recording(dir, agent.session.id))).pending > 0)
  await send(createUserMessage({ content: [{ type: 'text', text: 'new round for input priority' }], source: { kind: 'user' } }))
  await assistTool('assist')
  for (let tries = 0; tries < 200 && auxiliary.length < 3; tries++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(auxiliary.length, 3)
  cancelledWrapper.call(agent, { kind: 'user' }, { keepInbox: true })
  assert.equal(auxiliary[2].signal.aborted, false, '已卸载旧wrapper不取消新请求')
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'unrelated automatic context' }], source: { kind: 'runtime-context' } }), { surfaceOp: 'append' })
  await owner.observe(dir, agent.session.id)
  assert.equal(auxiliary[2].signal.aborted, false, '自动索引和cursor推进不取消辅助流')
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'new input while auxiliary still held' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(auxiliary[2].signal.aborted, true, '真实根输入立即取消，不等待异步observe')
  await owner.observe(dir, agent.session.id)
  assert.ok(agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.content?.some(block => block.text === 'new input while auxiliary still held')))
  for (let tries = 0; tries < 200; tries++) {
    assisted = (await assistTool('status')).value.assistedConsolidation
    if (assisted.budget.attempts.at(-1)?.state === 'cancelled') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  heldAuxiliary = false; omitUsage = true
  assert.equal((await call('another-pending-record')).isError, false)
  const moduleBeforePartial = loadModuleDefinition(dir)
  const smallBatch = 'moduleConfigs:\n  soul-maintenance:\n    assistedInputTarget: 1\n'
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
  const remaining = await owner.withEvidence([{ directory: dir, sessionId: agent.session.id }], signal, () => owner.records(dir, agent.session.id).filter(row => row.pending).map(row => row.entryId))
  assert.deepEqual(remaining, assisted.omitted)
  assert.equal((await consolidate({ expectedRevision: owner.status(dir).consolidationRevision, text: 'Manually organized remaining material.', refs: remaining })).state, 'published')
  assert.equal(backlogItem(), undefined)
  assert.equal(assistedItem()?.status, 'done')
  await assistTool('assist')
  await waitFor(async () => assert.equal((await assistTool('status')).value.assistedConsolidation.state, 'no-work'))
  assert.equal(backlogItem(), undefined, '无新增材料时保持清除')
  await owner.dispose()
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  assert.equal((await assistTool('status')).value.assistedConsolidation.budget.attempts.length, 4, '恢复不重置根会话预算')
  auxiliaryRules.dispose()
  const parentSourceIds = (await owner.withMemory([{ directory: dir, sessionId: agent.session.id }], signal, () => owner.records(dir, agent.session.id))).map(row => row.sourceId)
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
    await deliveryService.admit('alice', worker)
    t.after(retrieval.mount(worker.ctx, { paths: [], sessions: [] }, { agent: worker, sourceModuleId: 'alice', sourceModuleDir: dir }))
    return worker
  }
  const priorDetail = { action: 'detail', targetId: planning.value.reference.entryId }
  const priorSource = { reference: (await lookup(priorDetail)).reference }
  const denied = async (worker, detail = priorDetail, source = priorSource) => {
    assert.equal((await runLookup(detail, 'soul_ledger', worker)).isError, true)
    assert.equal((await runLookup(source, 'open_reference', worker)).isError, true)
  }
  const resumedChild = await delegate('resumed')
  await denied(resumedChild)
  const legacyAccess = permissionsFor(resumedChild, { memory: 'delegated', evidence: 'delegated' })
  await denied(resumedChild)
  legacyAccess.dispose()
  const restrictParent = permissionsFor(agent, { memory: 'none', evidence: 'none' })
  const restricted = await delegate('restricted')
  const generalStatus = (await root.commands.execute(restricted, '/prompt-tool module alice status', [], signal)).result
  assert.equal(generalStatus.kind, 'success')
  assert.equal(generalStatus.text.includes(priorDetail.targetId), false, '通用状态不能绕过子代理记忆授权')
  let offlineChild
  renameSync(boundRoot, boundRoot + '.offline')
  try { offlineChild = await delegate('offline') }
  finally { renameSync(boundRoot + '.offline', boundRoot) }
  restrictParent.dispose()
  await deliveryService.admit('alice', offlineChild)
  await denied(offlineChild)
  await denied(restricted)
  const evidenceOnly = permissionsFor(restricted, { evidence: 'global' })
  assert.equal((await runLookup(priorDetail, 'soul_ledger', restricted)).isError, true)
  assert.ok((await lookup(priorSource, 'open_reference', restricted)).content)
  const nested = await delegate('nested', restricted)
  await denied(nested)
  const memoryOnly = permissionsFor(nested, { memory: 'global' })
  assert.equal((await lookup(priorDetail, 'soul_ledger', nested)).entry.id, priorDetail.targetId)
  assert.equal((await runLookup(priorSource, 'open_reference', nested)).isError, true)
  memoryOnly.dispose()
  evidenceOnly.dispose()
  await denied(nested)
  await denied(restricted)
  const readAccess = { memory: 'global', evidence: 'global' }
  const explicit = permissionsFor(resumedChild, readAccess)
  await owner.dispose()
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  assert.equal(owner.participant(dir, resumedChild.session.id), undefined)
  assert.equal((await lookup(priorDetail, 'soul_ledger', resumedChild)).entry.id, priorDetail.targetId)
  assert.ok((await lookup(priorSource, 'open_reference', resumedChild)).content)
  explicit.dispose()
  await denied(resumedChild)
  await deliveryService.attached('alice', restricted, restricted.session.seq - 1)
  await denied(restricted)
  const child = await delegate('worker')
  const childId = child.session.id
  assert.equal(root.subagents.rootOf(child), agent)
  assert.equal((await runLookup({ action: 'append', type: 'fact', text: 'forbidden' }, 'soul_ledger', child)).isError, true)
  assert.equal((await runLookup({ action: 'assist' }, 'manage_soul', child)).isError, true)
  const childRules = createRuleRuntime(child.ctx, { agent: child })
  t.after(() => childRules.dispose())
  const grant = permissions => childRules.replace([{ moduleId: 'alice', rules: compileRules([promptRule(manualText), { id: 'permissions', if: { scope: { audience: 'subagent' } }, then: [{ id: 'grant', kind: 'soul-permissions', ...permissions }] }], { moduleId: 'alice' }) }])
  grant({ append: true })
  const priorPending = overview(childId).value
  evidenceObservation = () => { grant({ append: false }); evidenceObservation = undefined }
  assert.equal((await runLookup({ action: 'append', type: 'fact', text: '权限收回后不写' }, 'soul_ledger', child)).isError, true)
  assert.equal(overview(childId).value, priorPending)
  grant({ append: true })
  const childResult = (await root.tools.execute({ agent: child, signal, calls: [{ type: 'tool-call', id: 'child-fact', name: 'soul_ledger', arguments: JSON.stringify({ moduleId: 'alice', action: 'append', type: 'fact', text: 'task experience' }) }] })).results[0].result
  assert.equal(childResult.isError, false, JSON.stringify(childResult))
  assert.equal(childResult.value.reference.sessionId, childId)
  assert.deepEqual((await lookup({ query: taskInput }, 'search_sources', child)).hits, [], '写账授权不放行原文检索')
  grant({ ...readAccess, learn: 'allow' })
  const delegatedSearch = await lookup({ query: taskInput }, 'search_sources', child)
  assert.ok(delegatedSearch.hits.some(hit => hit.reference.sessionId === childId && hit.reference.seqs.includes(childResult.value.reference.seq)), '子任务真实委派输入仍可检索，当前回合过滤仅针对助手和工具输出')
  const childLearning = (await lookup({ action: 'learn', text: 'delegate claims user preference', layer: 'expression', basis: 'explicit-long-term', ref: childResult.value.reference.entryId, expectedRevision: owner.status(dir).learningRevision }, 'manage_soul', child)).learning
  assert.equal(childLearning.state, 'candidate', '允许学习时子任务委派提示也不能充当用户长期意见')
  grant({ ...readAccess, learn: 'candidate', assist: true })
  const forcedCandidate = await lookup({ action: 'learn', text: '仅提交学习候选', layer: 'expression', basis: 'explicit-long-term', ref: planning.value.reference.entryId, expectedRevision: owner.status(dir).learningRevision }, 'manage_soul', child)
  assert.equal(forcedCandidate.learning.state, 'candidate', '可提交候选不能自动采纳父会话的明确长期反馈')
  assert.equal((await runLookup({ action: 'consolidate', refs: [childResult.value.reference.entryId], text: 'forbidden', expectedRevision: owner.status(dir).consolidationRevision }, 'manage_soul', child)).isError, true)
  const childConfirmation = await command({ action: 'learning-confirm', sourceId: childLearning.id, expectedRevision: owner.status(dir, child.session.id).revision }, child)
  assert.equal(childConfirmation.kind, 'error')
  assert.equal(owner.status(dir).binding.learning.find(row => row.id === childLearning.id).state, 'candidate')
  const rootInput = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source?.kind === 'user')
  assert.equal(owner.participant(dir, childId).rootSessionId, agent.session.id)
  assert.equal(childResult.value.reference.rootSessionId, agent.session.id)
  assert.equal(childResult.value.reference.rootMessageId, rootInput.data.id)
  assert.equal(bindingsTable.get(bindingId).participants, undefined, '写账和学习不持久化委派身份')
  const childAssist = await root.tools.execute({ agent: child, signal, calls: [{ type: 'tool-call', id: 'child-assist', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'assist' }) }] })
  assert.equal(childAssist.results[0].result.isError, false)
  await waitFor(async () => assert.equal((await lookup({ action: 'status' }, 'manage_soul', child)).assistedConsolidation.state, 'deferred'), { timeout: 5000 })
  assert.equal(backlogItem(childId), undefined)
  assert.equal(auxiliary.length, 4, '子代理共享根回合已消费额度，不能委派绕过')
  const childBudget = (await lookup({ action: 'status' }, 'manage_soul', child)).assistedConsolidation.budget
  assert.ok(childBudget.attempts.length && childBudget.attempts.every(row => row.state === undefined && row.reason === undefined), '共享预算不公开其他会话的任务状态或失败原因')
  assert.equal(backlogItem(), undefined, '子任务重复请求不会给根会话增加提醒')
  const lateEntry = await call('after-dispatch-on-same-source')
  assert.ok(parentSourceIds.includes(lateEntry.value.reference.sourceId))
  const lateEntryQuery = { action: 'detail', targetId: lateEntry.value.reference.entryId }
  assert.ok((await pending()).entries.some(row => row.entryId === lateEntryQuery.targetId))
  assert.ok((await pending({}, child)).entries.some(row => row.entryId === lateEntryQuery.targetId))
  const lateEntrySource = { reference: (await lookup(lateEntryQuery)).reference }
  assert.equal((await lookup(lateEntryQuery, 'soul_ledger', child)).entry.id, lateEntryQuery.targetId)
  assert.ok((await lookup(lateEntrySource, 'open_reference', child)).content)
  await denied(resumedChild, lateEntryQuery, lateEntrySource)
  await interruptLearning(child, childResult.value.reference.entryId)
  await owner.dispose()
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  grant({ append: true })
  const afterRestart = await lookup({ action: 'append', type: 'fact', text: '同一委派输入继续写账' }, 'soul_ledger', child)
  assert.equal(afterRestart.reference.sourceId, childResult.value.reference.sourceId)
  assert.equal(afterRestart.reference.rootMessageId, rootInput.data.id, '重开后同一来源仍归属初次写账的真实根输入')
  childRules.replace([])
  await denied(child, lateEntryQuery, lateEntrySource)
  assert.equal((await runLookup({ action: 'pending' }, 'manage_soul', child)).isError, true)
  const rewindHandle = await root.agents.create({ sessionId: 'record-rewind-child', agentOptions: { provider: 'fixture', model: 'normal' }, meta: { cwd: home, origin: 'rewind', parentSession: agent.session.id } })
  handles.push(rewindHandle)
  assert.equal(rewindHandle.agent.session.header.origin, 'rewind')
  assert.equal(rewindHandle.agent.session.header.parentSession, agent.session.id)
  const rewindRuntime = createRuleRuntime(rewindHandle.agent.ctx, { agent: rewindHandle.agent })
  rewindRuntime.replace(learningRules)
  await assert.doesNotReject(() => deliveryService.admit('alice', rewindHandle.agent), 'rewind 会话带 parentSession 不应被误判为缺少委派关系的子代理')
  assert.equal(owner.participant(dir, rewindHandle.agent.session.id).rootSessionId, 'record-rewind-child')
  rewindRuntime.dispose()
  otherProject.agent.send(createUserMessage({ content: [{ type: 'text', text: 'resolve pending records' }], source: { kind: 'user' } }), 'next-turn', true)
  await otherProject.agent.whenIdle()
  await owner.observe(dir, otherProject.agent.session.id)
  await send(createUserMessage({ content: [{ type: 'text', text: 'later private parent input' }], source: { kind: 'user' } }))
  heldAuxiliary = true
  const stopMaterial = await call('panel-stop')
  assert.equal(stopMaterial.isError, false, JSON.stringify(stopMaterial))
  const afterDispatch = { action: 'detail', targetId: stopMaterial.value.reference.entryId }
  assert.equal((await runLookup(afterDispatch, 'soul_ledger', child)).isError, true)
  assert.equal(overview(childId).value, overview(agent.session.id).value)
  grant({ memory: 'global' })
  const laterSource = { reference: (await lookup(afterDispatch, 'soul_ledger', child)).reference }
  assert.equal((await runLookup(laterSource, 'open_reference', child)).isError, true)
  grant(readAccess)
  assert.match((await lookup(laterSource, 'open_reference', child)).content, /later private parent input/)
  assert.deepEqual((await lookup({ query: 'later private parent input' }, 'search_sources', child)).hits, [])
  grant({ overview: false, memory: 'none', evidence: 'none' })
  assert.equal(overview(childId), undefined)
  assert.equal((await runLookup({ action: 'status' }, 'manage_soul', child)).isError, true)
  assert.equal((await runLookup({ action: 'list' }, 'soul_ledger', child)).isError, true)
  assert.equal((await runLookup(laterSource, 'open_reference', child)).isError, true)
  childRules.replace([])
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
  await denied(child, afterDispatch, laterSource)
  heldAuxiliary = false; omitUsage = false
  const failureReasons = new Set(), beforeFailures = auxiliary.length
  const pendingBeforeFailures = overview(agent.session.id).value
  for (const model of failedFinishes.keys()) {
    agent.model.select(selection)
    await send(createUserMessage({ content: [{ type: 'text', text: 'retry pending material' }], source: { kind: 'user' } }))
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
  assert.deepEqual(backlogItem().navigate, { kind: 'soul-organize', moduleId: 'alice' })
  assert.equal(await activities.stop(agent.session.id, backlogItem().id), false)
  const hiddenBacklog = permissionsFor(agent, { overview: false })
  try {
    assert.equal(backlogItem(), undefined)
    assert.equal((await runLookup({ action: 'pending' }, 'manage_soul')).isError, true)
  } finally { hiddenBacklog.dispose() }
  assert.equal(backlogItem()?.state, 'backlog')
  const owed = await pending({}, otherProject.agent)
  let clearedBacklog = false
  const releaseBacklog = activities.subscribe(agent.session.id, event => {
    if (!event.items.some(item => item.state === 'backlog')) clearedBacklog = true
  })
  const settled = await lookup({ action: 'consolidate', refs: owed.entries.map(row => row.entryId), text: '另一会话清空积压', expectedRevision: owed.consolidationRevision }, 'manage_soul', otherProject.agent).finally(releaseBacklog)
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
  const noEvidence = permissionsFor(agent, { evidence: 'none' })
  try {
    await assistTool('assist')
    await waitFor(() => assert.equal(assistedItem()?.state, 'missing-evidence'))
    assert.ok((await assistTool('status')).value.assistedConsolidation.notice)
    assert.equal(backlogItem(), undefined, '证据缺失只提示一次')
  } finally { noEvidence.dispose() }
  const resolvedElsewhere = await lookup({ action: 'consolidate', refs: [nextMaterial.value.reference.entryId], text: '另一会话整理', expectedRevision: owner.status(dir).consolidationRevision }, 'manage_soul', otherProject.agent)
  assert.equal(resolvedElsewhere.publication.state, 'published')
  assert.equal((await call('new-after-missing-evidence')).isError, false)
  const nextStatus = (await assistTool('status')).value.assistedConsolidation
  assert.equal(nextStatus.state, 'missing-evidence')
  assert.equal(nextStatus.notice, undefined, '清零后新材料不能恢复缺少证据的旧提示')
  await manage({ action: 'disable' })
  await denied(child, afterDispatch, laterSource)
  await manage({ action: 'enable' })
  await denied(child, afterDispatch, laterSource)
  await deliveryService.admit('alice', restricted)
  await denied(restricted)
  assert.doesNotMatch(await self(), /维修承诺结合零件与沟通需求|使用中文回答|Use detailed answers/, '重新启用不恢复失效来源的贡献')
  await deliveryService.admit('alice', resumedChild)
  resumedChild.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '继续受限任务' }], source: { kind: 'agent-message' } }), { surfaceOp: 'append' })
  const rejoin = permissionsFor(resumedChild, { append: true })
  try {
    const appended = await runLookup({ action: 'append', type: 'fact', text: '继续委派任务' }, 'soul_ledger', resumedChild)
    assert.equal(appended.isError, false, '重新启用后子任务仍可按重新核实的权限写入')
    const latestInput = resumedChild.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '新的委派输入' }], source: { kind: 'agent-message' } }), { surfaceOp: 'append' })
    await deliveryService.admit('alice', resumedChild)
    await deliveryService.attached('alice', resumedChild, resumedChild.session.seq - 1)
    const continued = await lookup({ action: 'append', type: 'fact', text: '重挂后继续' }, 'soul_ledger', resumedChild)
    assert.equal(continued.reference.seq, latestInput.seq, '重挂不得将新任务关联到上一条已登记的原文')
    await denied(resumedChild, lateEntryQuery, lateEntrySource)
  } finally { rejoin.dispose() }
  await send(createUserMessage({ content: [{ type: 'text', text: 'budget round' }], source: { kind: 'user' } }))
  for (let i = 0; i < 4; i++) await lookup({ action: 'append', type: 'container', text: '长度检查' + i + '🙂"'.repeat(1100) })
  const abstracts = await lookup({ action: 'recall', query: '长度检查' })
  assert.equal(abstracts.total, 4)
  assert.equal(abstracts.entries.length, 3)
  assert.ok(Buffer.byteLength(JSON.stringify(abstracts)) <= 2048)
  assert.ok(Buffer.byteLength(JSON.stringify(await lookup({ action: 'resume' }))) <= 1024)
  const requestDetail = { action: 'detail', targetId: abstracts.entries[0].id }
  assert.ok(Buffer.byteLength(JSON.stringify(await lookup(requestDetail))) <= 4096)
  assert.equal((await runLookup(requestDetail)).isError, true, '同轮再次读取超出预算')
  await send(createUserMessage({ content: [{ type: 'text', text: 'new budget round' }], source: { kind: 'user' } }))
  assert.equal((await lookup(requestDetail)).entry.id, requestDetail.targetId)
  const decision = { action: 'append', type: 'decision', topic: '修订核验', ref: 'fixture', text: '旧决定' }
  const a = (await lookup(decision)).reference.entryId
  const publish = (refs, text, error = false) => consolidate({ refs, text, expectedRevision: owner.status(dir).consolidationRevision }, error)
  const revisionSummary = await publish([a], '修订前发布摘要')
  const note = (await lookup({ action: 'append', type: 'fact', text: '独立事项' })).reference.entryId
  await publish([revisionSummary.candidateId, note], '修订前发布摘要的派生')
  const candidate = await propose({ ref: a, text: '修订前学习', layer: 'core' })
  await manage({ action: 'learning-confirm', sourceId: candidate.value.learning.id })
  const revisionLearning = () => memoryRead(() => owner.confirmedLearning(dir, fresh.agent.session.id).some(row => row.id === candidate.value.learning.id))
  assert.equal(await revisionLearning(), true)
  assert.equal((await lookup({ action: 'recall', query: '修订前发布摘要' })).total, 2)
  const b = (await lookup({ ...decision, text: '新决定', targetId: a })).reference.entryId
  assert.equal((await lookup({ action: 'recall', query: '修订前发布摘要' })).total, 0)
  assert.equal(await revisionLearning(), false)
  assert.equal((await lookup({ action: 'list', targetId: a })).entries[0].supersededBy, b)
  assert.deepEqual((await pending()).entries.filter(row => [a, b].includes(row.entryId)).map(row => row.entryId), [b])
  await publish([a, b], '拒绝旧引用', true)
  await publish([revisionSummary.candidateId, b], '拒绝旧派生', true)
  await publish([b], '新决定的摘要')
  await lookup({ action: 'append', type: 'invalidate', targetId: b, text: '作废', ref: 'fixture' })
  assert.equal((await pending()).entries.some(row => row.entryId === b || row.type === 'invalidate'), false)
  assert.equal((await lookup({ action: 'recall', query: '新决定的摘要' })).total, 0)
  for (const plugin of [(await peer('@deepseek-ai/dsh-fs-local')).default, LocalSubprocessRuntime, LocalSandboxProvider]) await root.use(plugin)
  await root.use(SandboxPolicyService, { workspaceRoot: home })
  await root.use(NodePtcRuntime)
  await agent.ctx.use({ inject: ['tools', 'ptcRuntime', 'workingDirectory'], apply(ctx) {
    const registry = new PtcToolRegistry(ctx, { name: 'run_code', runtime: ctx.ptcRuntime })
    registry.register(ctx.tools.get('soul_ledger', agent))
    registry.register(ctx.tools.get('manage_soul', agent))
    ctx.tools.include(registry)
  } })
  const { createPromptConfigs } = await import('../../src/engine/schema.ts')
  const removeGuide = coordinator.registerPreset('ledger-guide', {
    sourceId: 'ledger-guide', ctx: root,
    configs: createPromptConfigs([{ id: 'soul-ledger', position: 'after-all', text: '普通账本提示', dedupe: 'none' }]),
  })
  const recordTurn = createUserMessage({ content: [{ type: 'text', text: '记录进展' }], source: { kind: 'user' } })
  const append = 'await tools.soul_ledger({moduleId:"alice",action:"append",type:"fact",text})'
  programs.push(`const text="visible"; inspect((${append}).reference.entryId)`,
    `for (const text of ["one","two","three"]) ${append}; inspect("saved")`, `const text="later"; ${append}; inspect("saved")`)
  const start = primaryRequests.length
  await send(recordTurn)
  removeGuide()
  const ids = await owner.withMemory([{ directory: dir, sessionId: agent.session.id }], signal, () => owner.records(dir, agent.session.id)
    .filter(row => row.rootMessageId === recordTurn.id && row.pending).map(row => row.entryId))
  assert.equal(ids.length, 5)
  const requests = primaryRequests.slice(start)
  const notices = messages => messages.filter(row => row.source?.kind === 'plugin:soul-ledger-receipt')
  assert.deepEqual(requests.map(messages => notices(messages).length), [0, 0, 1, 1])
  const notice = notices(requests[2])[0]
  assert.equal(requests[2].at(-2).source.kind, 'plugin:soul-ledger')
  assert.equal(requests[2].at(-1), notice)
  assert.equal(notice.content[0].text, `alice / ${ids[1]}\nalice / ${ids[2]}`, '回执只列出待整理引用')
  assert.deepEqual(ids.map(id => notice.content.some(block => block.text?.includes(id))), [false, true, true, false, false])
  assert.equal(requests[2].findLast(row => row.role === 'tool').content[0].text.trim(), 'saved')
  assert.deepEqual(requests[2].slice(0, requests[1].length), requests[1], '补充引用时保留已有请求前缀')
  const readPending = 'inspect(JSON.stringify(await tools.manage_soul({moduleId:"alice",action:"pending",limit:1})))'
  const startOrganizing = primaryRequests.length
  programs.push(readPending, page => {
    const { entryId, summary } = page.entries[0]
    const args = { moduleId: 'alice', action: 'consolidate', text: '整理：' + summary, refs: [entryId], expectedRevision: page.consolidationRevision }
    return `inspect(JSON.stringify((await tools.manage_soul(${JSON.stringify(args)})).publication))`
  }, readPending)
  await send(createUserMessage({ content: [{ type: 'text', text: '整理一条' }], source: { kind: 'user' } }))
  const [before, receipt, after] = primaryRequests.slice(startOrganizing + 1).map(messages => JSON.parse(messages.findLast(row => row.role === 'tool').content[0].text))
  assert.equal(receipt.state, 'published')
  assert.equal(receipt.processed, 1)
  assert.equal(receipt.remaining, before.total - 1)
  assert.equal(receipt.remaining, after.total)
  assert.equal(receipt.consolidationRevision, after.consolidationRevision)
  assert.notEqual(after.entries[0]?.entryId, before.entries[0].entryId)
  const autoTurn = async (turn, pause = false) => {
    agent.session.append('turn/start', { turn })
    agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'auto-' + turn }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const saved = await call('auto-' + turn)
    assert.equal(saved.isError, false)
    if (pause) await manage({ action: 'disable' })
    agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    await owner.observe(dir, agent.session.id)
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
  await send(createUserMessage({ content: [{ type: 'text', text: 'automatic recording' }], source: { kind: 'user' } }))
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
  const autoText = autoDefinition.text.replace('modules: []', 'modules: [soul-maintenance]')
  commitModuleDefinition(autoDefinition, autoText + smallBatch)
  await variables.edit(dir, agent.session.id, { changes: { organize: 'yes' }, expectedRevision: variables.read(dir, agent.session.id).revision }, { signal })
  const dispatch = createRuleRuntime(agent.ctx, { agent, variableStore })
  const dispatchRule = options => [{ moduleId: 'alice', rules: compileRules([{
    id: 'organize-backlog',
    if: { all: [
      { scope: { audience: 'main', modelScope: 'pro' } },
      { activity: { activityId: 'soul-overview', state: 'pending', op: 'gte', value: '3' } },
      { variable: { scope: 'session', key: 'organize', value: 'yes' } },
    ] },
    then: [{ id: 'auto', kind: 'auxiliary-dispatch', task: 'soul-continuity-organize', ...options }],
  }], { moduleId: 'alice' }) }]
  dispatch.replace(dispatchRule())
  const pausedEntry = await autoTurn(99, true)
  const pausedHistory = owner.status(dir).binding.histories
  const pendingLoads = evidenceLoads
  const pausedPage = await pending({ limit: 1 })
  assert.equal(evidenceLoads, pendingLoads, '暂停时查待整理清单不读取历史')
  assert.equal(pausedPage.total, after.total + 1, '暂停仍可读取积压')
  assert.equal(overview(agent.session.id).value, String(pausedPage.total))
  assert.equal(overview(agent.session.id).navigate.kind, 'workbench', '暂停时不引导发起整理')
  assert.equal((await assistTool('assist')).isError, true)
  assert.equal((await runLookup({ action: 'learn', layer: 'experience', ref: pausedEntry, text: 'paused learning', expectedRevision: owner.status(dir).learningRevision }, 'manage_soul')).isError, true)
  await consolidate({ text: 'paused publication', refs: [pausedEntry], expectedRevision: pausedPage.consolidationRevision }, true)
  assert.equal(auxiliary.length, automaticBaseline, '回合结束前暂停，不能再向辅助模型发送已记材料')
  const gap = createUserMessage({ content: [{ type: 'text', text: 'PAUSED MATERIAL' }], source: { kind: 'user' } })
  await send(gap)
  assert.equal((await call('during-pause')).isError, true)
  assert.deepEqual(owner.status(dir).binding.histories, pausedHistory)
  await owner.dispose()
  owner = await openSoulKnowledge(facility, loadKnowledgeSession)
  assert.equal(owner.status(dir, agent.session.id).continuity.enabled, false, '重新挂载不改变暂停选择')
  dispatch.replace([])
  await manage({ action: 'enable' })
  await send(createUserMessage({ content: [{ type: 'text', text: 'RESUMED MATERIAL' }], source: { kind: 'user' } }))
  const gapSeq = agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.id === gap.id).seq
  assert.equal(owner.status(dir).binding.histories.some(row => row.sessionId === agent.session.id && row.seqs.includes(gapSeq)), false, '恢复后不补采暂停期间的消息')
  const unmountResumed = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, { agent, sourceModuleId: 'alice', sourceModuleDir: dir })
  try { assert.equal((await search('PAUSED MATERIAL')).hits.some(hit => hit.reference.sessionId === agent.session.id && hit.reference.seqs.includes(gapSeq)), false, '临时搜索不暴露暂停期间的消息') }
  finally { unmountResumed() }
  const beforeDispatch = assistedItem()?.id
  await autoTurn(100)
  assert.equal(assistedItem()?.id, beforeDispatch, '有写账但没有派遣规则时不启动自动整理')
  await publish((await pending()).entries.map(row => row.entryId), '整理既有记录')
  otherProject.agent.send(createUserMessage({ content: [{ type: 'text', text: 'older material' }], source: { kind: 'user' } }), 'next-turn', true)
  await otherProject.agent.whenIdle()
  const unavailableEntry = (await lookup({ action: 'append', type: 'fact', text: 'other session' }, 'soul_ledger', otherProject.agent)).reference.entryId
  dispatch.replace(dispatchRule())
  const batch = [await autoTurn(101)]
  assert.equal(assistedItem()?.id, beforeDispatch, '积压不足三条时不自动派遣')
  const noAssist = permissionsFor(agent, { assist: false })
  try {
    batch.push(await autoTurn(102))
    assert.equal(assistedItem()?.id, beforeDispatch, '满足阈值时仍须获得自动整理授权')
    assert.equal(auxiliary.length, automaticBaseline)
    assert.equal((await assistTool('assist')).isError, true)
  } finally { noAssist.dispose() }
  const noDirect = permissionsFor(agent, { consolidate: false })
  try {
    await publish(batch, '直接整理仍受限', true)
    agent.session.append('turn/start', { turn: 104 })
    agent.session.append('turn/end', { turn: 104, reason: { kind: 'no-visible-output' } })
    await owner.observe(dir, agent.session.id)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(assistedItem()?.id, beforeDispatch, '没有真实用户消息的回合不能消耗整理额度')
    let attempted = false
    evidenceObservation = id => {
      if (id !== otherProject.agent.session.id) return
      attempted = true
      throw new Error('fixture unavailable history')
    }
    await send(createUserMessage({ content: [{ type: 'text', text: 'no new records' }], source: { kind: 'user' } }))
    await waitForAssist('missing-evidence')
    assert.ok(attempted)
    assert.deepEqual(batchRefs(automaticBaseline), batch.map(ref => [ref]))
    assert.deepEqual(auxiliary.slice(automaticBaseline).map(call => call.system), [automaticText, automaticText], '自动续批使用更新后的规则正文')
    assert.deepEqual([assisted.processed, assisted.remaining], [2, 1])
    assert.deepEqual(assistedItems().map(item => item.status), ['attention'])
    const route = ({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort })
    assert.deepEqual([route(auxiliary[0]), route(auxiliary.at(-1))], [
      { ...dedicated.model, reasoningEffort: dedicated.reasoningEffort },
      { ...sharedModel.model, reasoningEffort: sharedModel.reasoningEffort },
    ])
  } finally { evidenceObservation = undefined; noDirect.dispose() }
  assert.deepEqual((await pending()).entries.map(row => row.entryId), [unavailableEntry])
  commitModuleDefinition(loadModuleDefinition(dir), autoText)
  dispatch.replace(dispatchRule({ assistedInputTarget: 1 }))
  const beforeDrain = auxiliary.length
  const recovered = [unavailableEntry, await autoTurn(105), await autoTurn(106)]
  await waitFor(() => assert.equal(overview(agent.session.id).value, '0'), { timeout: 5000 })
  await waitForAssist('published')
  assert.deepEqual(batchRefs(beforeDrain), recovered.map(ref => [ref]))
  assert.deepEqual([assisted.processed, assisted.remaining, (await pending()).total], [3, 0, 0])
  assert.deepEqual(assisted.budget.attempts.slice(-3).map(row => row.state), ['published', 'published', 'published'])
  assert.equal(backlogItem(), undefined)

  await send(createUserMessage({ content: [{ type: 'text', text: 'manual batch' }], source: { kind: 'user' } }))
  const beforeManual = auxiliary.length, manual = []
  for (const id of ['manual-a', 'manual-b', 'manual-c']) manual.push((await call(id)).value.reference.entryId)
  assert.equal((await assistTool('assist')).isError, false)
  await waitForAssist('published')
  assert.deepEqual(batchRefs(beforeManual), [manual], '手动整理仍按模块输入目标一次处理三条')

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

  const failRoute = root.auxiliaryModel.registerPreference('soul-continuity-organize', () => ({ model: { provider: 'fixture', model: 'timeout' } }))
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
  const afterAutomatic = auxiliary.length
  await send(createUserMessage({ content: [{ type: 'text', text: 'verify selected evidence' }], source: { kind: 'user' } }))
  const selected = (await call('verify-selected')).value.reference
  assert.deepEqual((await pending()).entries.map(row => row.entryId), [selected.entryId])
  replacedSeq = selected.seq
  replaceOnPrepare = true
  try {
    assert.equal((await assistTool('assist')).isError, false, '关闭派遣规则后仍可手动整理')
    await waitFor(() => assert.ok(['cancelled', 'failed'].includes(assistedItem()?.state)))
    assert.ok(replaceEvidence)
    assert.equal(auxiliary.length, afterAutomatic, '准备路由期间原文被替换时不得向模型发送材料')
  } finally { replaceOnPrepare = false; replaceEvidence = false }

  await send(createUserMessage({ content: [{ type: 'text', text: 'unload assisted job' }], source: { kind: 'user' } }))
  assert.equal((await call('unload-pending')).isError, false)
  const { createSoulAssisted } = await import('../../src/runtime/soul-assisted.ts')
  let organizer, stateAtCleanup
  const plugin = await root.use({ inject: ['agents', 'llm'], apply(ctx) {
    organizer = createSoulAssisted(ctx, () => owner, () => dir, deliveryService.admit)
    ctx.effect(() => () => {
      stateAtCleanup = organizer.status('alice', agent).budget.attempts.at(-1).state
      organizer.dispose()
    })
  } })
  heldAuxiliary = true
  try {
    await organizer.request('alice', agent)
    await waitFor(() => assert.equal(auxiliary.length, afterAutomatic + 1))
  } finally { await plugin.dispose(); heldAuxiliary = false }
  assert.equal(auxiliary.at(-1).signal.aborted, true)
  assert.equal(stateAtCleanup, 'cancelled', '卸载须在释放服务前取消辅助流并结算预算')
  await send(createUserMessage({ content: [{ type: 'text', text: 'replace running prompt' }], source: { kind: 'user' } }))
  heldAuxiliary = true
  try {
    assert.equal((await assistTool('assist')).isError, false)
    await waitFor(() => assert.equal(auxiliary.length, afterAutomatic + 2))
    setPrompts(promptRule('replacement'))
    assert.ok(auxiliary.at(-1).signal.aborted, '提示规则被替换时在途请求立即取消')
    await waitForAssist('cancelled')
  } finally { heldAuxiliary = false }
  await send(createUserMessage({ content: [{ type: 'text', text: 'conflict on generating' }], source: { kind: 'user' } }))
  setPrompts(promptRule(manualText), { ...promptRule('conflicting', 'duplicate'), if: { activity: { activityId: 'soul-assisted', state: 'generating' } } })
  const beforeConflict = auxiliary.length
  assert.equal((await assistTool('assist')).isError, false)
  await waitForAssist('failed')
  assert.equal(auxiliary.length, beforeConflict, '生成状态下出现提示冲突时不能发送材料')
  await root.subagents.drainDescendants([agent])
  deliveryService.detached('alice', agent)
  assert.deepEqual(assistedItems(), [])
  excluded.add(agent.id)
  const beforeRelease = owner.status(dir).binding.histories.length
  agent.send(createUserMessage({ content: [{ type: 'text', text: 'RELEASED MATERIAL' }], source: { kind: 'user' } }), 'next-turn', true)
  await agent.whenIdle()
  await owner.dispose()
  owner = await openSoulKnowledge(facility, async id => root.sessions.get(id))
  assert.equal(owner.status(dir).binding.histories.length, beforeRelease, '启动只恢复原文登记，不追溯释放期间事件')
  await manage({ action: 'disable' })
  const count = owner.status(dir).binding.histories.length
  await send(createUserMessage({ content: [{ type: 'text', text: 'AFTER DISABLE' }], source: { kind: 'user' } }))
  assert.equal(owner.status(dir).binding.histories.length, count)
  assert.equal((await call()).isError, true)
})

test('会话面板停止所属会话的维护周期并在卸载后清除索引活动', { timeout: 10000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'soul-maintenance-activity-'))
  t.after(async () => { await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'alice')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  writeFileSync(join(dir, 'data', 'SELF.src.md'), 'Maintenance fixture')
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(SessionDataPersisted)
  for (const plugin of [Llm, Projections, Prompt, Tools, Native, Agents, Loop]) await root.use(plugin)
  const { installSoulRuntime } = await import('../../src/runtime/soul-runtime.ts')
  const host = { root: home, target: () => ({ id: 'alice', dir }) }
  const activities = installSessionActivities(root)
  installSoulRuntime(root, host, () => ['alice'], () => undefined)
  root.provide(SESSION_ACTIVITIES_SERVICE, activities)
  const first = await root.agents.create({ sessionId: 'maintenance-first' })
  const other = await root.agents.create({ sessionId: 'maintenance-other' })
  const agent = first.agent
  const service = root.get(SOUL_MAINTENANCE_SERVICE)
  const mount = { agent, sourceModuleId: 'alice', sourceModuleDir: dir }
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
  assert.equal(item().status, 'failed')
  const retrieval = root.get(toolServiceName('retrieval'))
  const releaseRetrieval = retrieval.mount(agent.ctx, { paths: [], sessions: [] }, mount)
  const stages = new Set()
  const unsubscribe = activities.subscribe(agent.session.id, snapshot => stages.add(snapshot.items[0]?.status))
  await service.tick('alice')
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
  const toolOwner = await root.use(Tool, { provider: 'spawn', maxDepth: 1 })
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
  assert.throws(() => compileRules([{ id: 'restricted', if: { soul: { pending: true } }, then: [external] }]), /soul reminder/)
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
  const messages = agent => agent.inbox.nextStep.filter(message => message.source?.kind.startsWith('plugin:'))
    .map(message => message.content[0].text)
  assert.deepEqual(messages(parent), ['external'])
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
  assert.equal(child.session.snapshotEvents().findLast(event => event.type === 'turn/end').data.reason.kind, 'aborted')
  await toolOwner.dispose()
  assert.equal(delegationLimitsStatus(parent, accepted, 'maxDepth').available, false)
})

test('activityOf 与 boundary 在长会话中不调用 snapshotEvents() 全量扫描', { timeout: 20000 }, async t => {
  const root = new Context(), home = mkdtempSync(join(tmpdir(), 'pt-o1-activity-'))
  const dir = join(home, 'modules', 'alice')
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'module.yml'), 'id: alice\nmodules: []\nrules: []\n')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  restoreModuleRules(dir)
  const storage = await import('@deepseek-ai/dsh-storage')
  const json = await import('@deepseek-ai/dsh-storage-json')
  const domain = await import('@deepseek-ai/dsh-storage-domain')
  const { openSoulKnowledge } = await import('../../src/host/soul-knowledge.ts')
  const { installSoulRuntime } = await import('../../src/runtime/soul-runtime.ts')
  const { registerManageSoulTool } = await import('../../src/runtime/manage-soul.ts')
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { loadKnowledgeSession } = await import('../../src/runtime/soul-knowledge.ts')
  const { SOUL_SELF_SERVICE } = await import('../../src/engine/service-names.ts')
  await root.use(Sessions)
  await root.use(Persistence, { root: join(home, 'sessions'), compression: 'none' })
  await root.use(storage.default)
  root.provide('settings', {})
  await root.use(json, { root: join(home, 'storage') })
  await root.use(domain, { backend: 'json' })
  root.provide('workingDirectory', { get: session => session.header.cwd ?? home, ensure: async () => home, set: async () => home })
  const owner = await openSoulKnowledge(root.storageDomain, (id, signal) => loadKnowledgeSession(root, id, signal))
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
  const observation = installSoulRuntime(root, host, () => (enabled ? ['alice'] : []), () => variables, () => owner)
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
  registerManageSoulTool(root, host, observation, () => variables, () => owner)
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

  const attachedBoundaries = []
  const soul = root.get(SOUL_SELF_SERVICE)
  const originalAttached = soul.attached
  soul.attached = async (id, agent, boundary) => {
    attachedBoundaries.push({ sessionId: agent.session.id, boundary })
    return originalAttached(id, agent, boundary)
  }

  enabled = true
  const statusOf = async () => (await root.tools.execute({
    agent: longHandle.agent,
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'status', name: 'manage_soul', arguments: JSON.stringify({ moduleId: 'alice', action: 'status' }) }],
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
  const emptyRecord = attachedBoundaries.find(item => item.sessionId === 'o1-empty-session')
  const longRecord = attachedBoundaries.find(item => item.sessionId === 'o1-long-session')
  assert.equal(emptyRecord?.boundary, -1, '空会话 seq=0 时 boundary 必须为 -1')
  assert.equal(longRecord?.boundary, longSession.seq - 1, '长会话 boundary 必须等于 seq - 1')
  assert.equal(emptySnapshotCalls, 0, '空会话计算 boundary 不得调用 snapshotEvents()')
  assert.equal(longSnapshotCalls, 0, '长会话计算 boundary 不得调用 snapshotEvents()')
})
