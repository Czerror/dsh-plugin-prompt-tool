import { unwatchFile, watchFile } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-data'
import { userModulesDir } from '../host/module-dirs.ts'
import { readModulesRevision } from '../host/module-spec.ts'
import { createProcessHostControls } from '../engine/host-control-process.ts'
import { failureReason, ModuleWriteError, rulesConflict, withModuleLock } from '../host/module-write.ts'
import { createRuleDiagnosticsLedger, emptyRuleDiagnostics, type RuleDiagnosticsSnapshot } from './rule-diagnostics.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import { createPublicationQueue, PartialPublicationError, type PublicationIssue } from './publication/queue.ts'
import type { PublicationFailure } from '../shared/publication.ts'
import type { PersonaCapture } from './persona-registration.ts'
import { enableTablePath, readStorageConfig, type StorageConfigSnapshot } from '../host/config-store.ts'
import { ModuleLayerSettingsError, readLayerSettings } from '../host/module-layer-settings.ts'
import { isDelegated } from '../engine/shared.ts'
import type { CapabilityStatus } from '../shared/bridge-contract.ts'
import { createAgentMounts, mountRecoveryFailed, type MountedAgent } from './publication/agent-mounts.ts'
import { createModuleSnapshots, dependenciesCurrent, dependencyStamp, fileStamp } from './publication/module-snapshots.ts'
import { forAudience, requireServices, restrictRecovery, ModulePreparationError, type ModuleSelection, type PreparedAssembly } from './capabilities/prepare-module.ts'
import { duplicateDedupeIdentities, validateCrossModuleGroups, validatePrepared } from './capabilities/check-composition.ts'
export { prepareAssembly } from './capabilities/prepare-module.ts'

export interface AgentAssemblyRuntime {
  settled(): Promise<void>
  moduleIds(sessionId: string): readonly string[]
  capabilityStatus(moduleId: string): CapabilityStatus[]
  ruleDiagnostics(): RuleDiagnosticsSnapshot
  refresh(moduleId?: string, expectedGeneration?: string): Promise<void>
  refreshModule(moduleId: string, expectedGeneration?: string): Promise<void>
  schedule(moduleId?: string): void
  adoptAtNextRequest(moduleId: string, generation: string): boolean
  publicationFailures(moduleId?: string): PublicationFailure[]
  moduleGenerations(moduleId: string): Array<{ agentId: string; generation?: string }>
  dispose(): Promise<void>
}

export interface AgentAssemblyOptions {
  sessionVariables?: () => SessionVariableOwner | undefined
  moduleRoot: string
  enabledModules: (source?: StorageConfigSnapshot['source']) => readonly string[]
  personaCapture?: PersonaCapture
  warn?: (message: string) => void
}

export function createAgentAssembly(ctx: Context, options: AgentAssemblyOptions): AgentAssemblyRuntime {
  const deferredRules = new Set<string>()
  let adoptingDeferred = false
  const ruleDiagnostics = createRuleDiagnosticsLedger()
  const processControls = createProcessHostControls(ctx, record => ruleDiagnostics.record(record))
  let processStamp: string | undefined
  let publicationDependencies: ReadonlyMap<string, string> = new Map()
  const processSources = new Map<string, PreparedAssembly>()
  const lastGood = new WeakMap<Agent, Map<string, PreparedAssembly>>()
  const sourceInputs = new WeakMap<PreparedAssembly, { signature: string; generation: string; version: string; dependencies: ReadonlyMap<string, string> }>()
  const isBroken = (error: unknown): boolean => error instanceof ModuleLayerSettingsError
    || (error instanceof ModuleWriteError && (error.status === 400 || error.status === 403))
  const rejectedVersions = new WeakMap<Agent, Map<string, Map<string, string>>>()
  const knownAgents = new Set<Agent>()
  const watched = new Map<string, () => void>()
  const disposed = new WeakSet<Agent>()
  let pending: Promise<void> = Promise.resolve()
  let isCurrentPublication: ((file: string) => boolean) | undefined
  const serialQueue = createTargetQueue()
  let active = true
  const warn = (error: unknown): void => {
    const message = `prompt-tool: 运行时配装失败：${failureReason(error)}`
    if (options.warn !== undefined) options.warn(message)
    else ctx.logger?.warn?.(message)
  }
  const reportedDuplicates = new Set<string>()
  const warnOnce = (message: string): void => {
    if (reportedDuplicates.has(message)) return
    if (reportedDuplicates.size >= 256) reportedDuplicates.clear()
    reportedDuplicates.add(message)
    if (options.warn !== undefined) options.warn(message)
    else ctx.logger?.warn?.(message)
  }
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = serialQueue.run('assembly', task)
    pending = next.then(() => {}, () => {})
    return next
  }
  const reject = (agent: Agent, item: PreparedAssembly, error: unknown): void => {
    let rejected = rejectedVersions.get(agent)
    if (rejected === undefined) { rejected = new Map(); rejectedVersions.set(agent, rejected) }
    let versions = rejected.get(item.moduleId)
    if (versions === undefined) { versions = new Map(); rejected.set(item.moduleId, versions) }
    versions.set(sourceInputs.get(item)?.version ?? '', failureReason(error))
    if (lastGood.get(agent)?.get(item.moduleId) === item) lastGood.get(agent)?.delete(item.moduleId)
  }

  const snapshots = createModuleSnapshots(options.moduleRoot, warnOnce)
  const { readDefinitions, sourceSignature, unchanged } = snapshots
  const mounts = createAgentMounts(ctx, options, {
    warn, warnOnce, ruleDiagnostics,
    isActive: agent => active && !disposed.has(agent),
    accepted(agent, item) {
      let good = lastGood.get(agent)
      if (good === undefined) {
        good = new Map()
        lastGood.set(agent, good)
      }
      good.set(item.moduleId, item)
    },
    failed(agent, owners, error) {
      for (const item of owners) { reject(agent, item, error); publication.schedule(item.moduleId) }
      warn(new Error(`模块 ${owners.map(item => item.moduleId).join('、')} 初始化失败：${failureReason(error)}`, { cause: error }))
    },
  })
  const { mount, release } = mounts

  const assemblyStamp = (ids: readonly string[]): string => readModulesRevision(options.moduleRoot, ids)
  const readAssemblyModuleIds = (): readonly string[] => {
    const { source } = readStorageConfig(options.moduleRoot)
    readLayerSettings(source.layerSettings)
    return options.enabledModules(source)
  }
  const currentDependencies = (item: PreparedAssembly): boolean => {
    const files = sourceInputs.get(item)?.dependencies
    return files === undefined || dependenciesCurrent(files)
  }
  const mountedDependenciesCurrent = (current: MountedAgent): boolean => dependenciesCurrent(current.dependencies)
  const watchSources = (): void => {
    const files = new Set([enableTablePath(options.moduleRoot), enableTablePath(userModulesDir()), ...publicationDependencies.keys()])
    for (const [file, listener] of watched) if (!files.has(file)) {
      unwatchFile(file, listener); watched.delete(file)
    }
    for (const file of files) if (!watched.has(file)) {
      const listener = (): void => {
        if (!active) return
        try {
          if (isCurrentPublication?.(file) === true) return
          const ids = options.enabledModules(), stamp = assemblyStamp(ids)
          const agents = new Set([...knownAgents, ...(ctx.get('agents')?.list() ?? [])])
          let changed = processStamp !== stamp || !dependenciesCurrent(publicationDependencies)
          let definitions: ReturnType<typeof readDefinitions> | undefined
          for (const agent of agents) {
            if (disposed.has(agent)) continue
            const current = mounts.currentFor(agent)
            if (current?.stamp === stamp && mountedDependenciesCurrent(current)) continue
            if (current !== undefined && mountedDependenciesCurrent(current)
              && unchanged(definitions ??= readDefinitions(ids), current.content)) current.stamp = stamp
            else changed = true
          }
          if (changed) publication.schedule()
        } catch { publication.schedule() }
      }
      watched.set(file, listener)
      watchFile(file, { persistent: false, interval: 200 }, listener)
    }
  }
  type Retry = readonly string[] | boolean
  type Expected = { id: string; generation: string }
  function beginReplacement(targets: readonly Agent[], expected?: Expected, moduleIds?: readonly string[]) {
    const files = new Map([options.moduleRoot, userModulesDir()].map(root => {
      const file = enableTablePath(root)
      return [file, fileStamp(file)] as const
    }))
    const observed = new Map<string, string>()
    isCurrentPublication = file => files.has(file) ? fileStamp(file) === files.get(file)
      : observed.has(file) && dependencyStamp(file) === observed.get(file)
    const ids = [...readAssemblyModuleIds()]
    const stamp = assemblyStamp(ids)
    const scopedIds = stamp === processStamp ? moduleIds : undefined
    watchSources()
    const live = targets.filter(agent => active && !disposed.has(agent))
    const affected = live.filter(agent => scopedIds === undefined || scopedIds.some(id =>
      ids.includes(id) || mounts.currentFor(agent)?.moduleIds.includes(id)))
    const failures: PublicationIssue[] = []
    const definitions = readDefinitions(ids, files, scopedIds, expected === undefined)
    if (expected !== undefined) {
      const source = definitions.get(expected.id) ?? readDefinitions([expected.id], files).get(expected.id)!
      if ('error' in source) throw source.error
      if (source.generation !== expected.generation) throw rulesConflict('模块定义已更新，请重新读取')
    }
    const signatureSnapshot = new Map([...definitions].map(([id, source]) => [id, sourceSignature(source)]))
    const batchCurrent = (): boolean => JSON.stringify(options.enabledModules()) === JSON.stringify(ids)
      && dependenciesCurrent(files, fileStamp) && dependenciesCurrent(observed)
    const stale = new Error('模块定义在准备期间持续变化，已安排重新发布')
    const { prepare, accept } = snapshots.beginBatch(observed)
    const rememberDependencies = (item: PreparedAssembly): void => {
      for (const [file, version] of sourceInputs.get(item)?.dependencies ?? []) {
        if (!observed.has(file)) observed.set(file, version)
      }
    }
    return { ids, stamp, live, affected, failures, definitions, signatureSnapshot, batchCurrent, stale,
      prepare, accept, observed, rememberDependencies }
  }
  type Batch = ReturnType<typeof beginReplacement>

  async function prepareProcess(batch: Batch) {
    const { definitions, observed, prepare, rememberDependencies, failures } = batch
    const processCandidates = new Map<string, PreparedAssembly | null>()
    const enabledProcessRules = new Map<string, ReadonlySet<string>>()
    for (const [id, source] of definitions) {
      try {
        if ('error' in source) {
          for (const [file, version] of source.dependencies ?? []) if (!observed.has(file)) observed.set(file, version)
          throw source.error
        }
        const processRules = source.spec.rules?.filter(rule => rule.executionScope === 'process' && rule.enabled !== false)
        if (!processRules?.length) { processCandidates.set(id, null); continue }
        const old = processSources.get(id)
        if (old !== undefined && sourceInputs.get(old)?.signature === source.signature && currentDependencies(old)) {
          rememberDependencies(old)
          processCandidates.set(id, old)
        } else {
          if (old) enabledProcessRules.set(id, new Set(processRules.map(rule => rule.id)))
          const { item, dependencies, version } = await prepare(id, source)
          sourceInputs.set(item, { signature: source.signature, generation: source.generation, version, dependencies })
          processCandidates.set(id, item.rules.some(rule => rule.executionScope === 'process' && rule.enabled) ? item : null)
        }
      } catch (error) {
        if (isBroken(error) || (error instanceof ModulePreparationError && !error.selection.ruleAudiences.size)) processCandidates.set(id, null)
        failures.push({ moduleId: id, error: new Error(`模块 ${id}（进程）准备失败：${failureReason(error)}`, { cause: error }) })
      }
    }
    return { processCandidates, enabledProcessRules }
  }
  type ProcessPlan = Awaited<ReturnType<typeof prepareProcess>>

  async function withdrawInvalid(batch: Batch, { processCandidates, enabledProcessRules }: ProcessPlan) {
    const { ids, definitions, live, failures, batchCurrent } = batch
    const retained = new Set(ids.filter(id => {
      const source = definitions.get(id)!
      return !('error' in source && isBroken(source.error))
    }))
    if (enabledProcessRules.size || [...processSources.keys()].some(id => !retained.has(id) || processCandidates.get(id) === null)) {
      const keep = new Set([...retained].filter(id => processCandidates.get(id) !== null))
      await processControls.retain([...keep], enabledProcessRules)
      for (const id of processSources.keys()) if (!keep.has(id)) processSources.delete(id)
      if (!batchCurrent()) return false
    }
    for (const agent of live) {
      const good = lastGood.get(agent)
      for (const id of good?.keys() ?? []) if (!retained.has(id)) good?.delete(id)
      const current = mounts.currentFor(agent)
      if (!current || current.moduleIds.every(id => retained.has(id))) continue
      const survivors = current.prepared.filter(item => retained.has(item.moduleId))
      try {
        await mount(agent, survivors, [], '', new Map(), current.dependencies)
      } catch (error) {
        await release(agent.id, agent)
        failures.push({ error: new Error(`Agent ${agent.id} 撤回失效模块时释放了装配：${failureReason(error)}`, { cause: error }) })
      }
      if (!batchCurrent()) return false
    }
    return true
  }

  async function prepareAgent(agent: Agent, batch: Batch, retry: Retry) {
    const { definitions, failures, rememberDependencies, prepare, batchCurrent } = batch
    const previous = mounts.currentFor(agent)
    if (retry === true) rejectedVersions.delete(agent)
    else if (Array.isArray(retry)) for (const id of retry) rejectedVersions.get(agent)?.delete(id)
    const good = lastGood.get(agent)
    const audience = isDelegated(agent.session) ? 'subagent' : 'main'
    const withdrawals = new Map<PreparedAssembly, PreparedAssembly | null>()
    const retain = (items: PreparedAssembly[]) => withdrawals.size ? items.flatMap(item => {
      const next = withdrawals.get(item)
      return next === null ? [] : [next ?? item]
    }) : items
    const prepared: PreparedAssembly[] = []
    const previousSources = new Map(previous?.prepared.map(item => [item.moduleId, item]))
    for (const [id, source] of definitions) {
      const old = previousSources.get(id)
      let selection: ModuleSelection | undefined
      try {
        if ('error' in source) throw source.error
        const oldInputs = old === undefined ? undefined : sourceInputs.get(old)
        let item: PreparedAssembly
        let version: string
        let dependencies: ReadonlyMap<string, string>
        if (old !== undefined && oldInputs?.signature === source.signature && currentDependencies(old)) {
          item = old
          version = oldInputs.version
          dependencies = oldInputs.dependencies
          rememberDependencies(old)
        } else {
          const definition = await prepare(id, source)
          dependencies = definition.dependencies
          version = definition.version
          selection = definition.item
          item = forAudience(definition.item, audience, old)
        }
        requireServices(item.services, name => agent.ctx.get(name) !== undefined)
        if (rejectedVersions.get(agent)?.get(id)?.has(version)) {
          failures.push({ moduleId: id, error: new Error(`模块 ${id}（Agent ${agent.id}）上次发布失败：${rejectedVersions.get(agent)!.get(id)!.get(version)}`) })
          const fallback = good?.get(id)
          if (fallback !== undefined) prepared.push(fallback)
        } else {
          rejectedVersions.get(agent)?.delete(id)
          if (item !== old) {
            sourceInputs.set(item, { signature: source.signature, generation: source.generation, version, dependencies })
          }
          prepared.push(item)
        }
      }
      catch (error) {
        if (error instanceof ModulePreparationError) selection = error.selection
        failures.push({ moduleId: id, error: new Error(`模块 ${id}（Agent ${agent.id}）准备失败：${failureReason(error)}`, { cause: error }) })
        if (isBroken(error)) {
          for (const prior of [old, good?.get(id)]) if (prior) withdrawals.set(prior, null)
        } else {
          const fallback = good?.get(id)
          if (fallback !== undefined) prepared.push(fallback)
        }
      }
      if (selection) for (const prior of new Set([old, good?.get(id)])) {
        if (prior === undefined) continue
        const restricted = restrictRecovery(prior, selection, audience)
        if (restricted !== prior) withdrawals.set(prior, restricted)
      }
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    if (withdrawals.size) {
      if (!batchCurrent()) return undefined
      for (const [prior, restricted] of withdrawals) {
        if (good?.get(prior.moduleId) !== prior) continue
        if (restricted === null) good.delete(prior.moduleId)
        else good.set(prior.moduleId, restricted)
      }
      if (previous?.prepared.some(item => withdrawals.has(item))) {
        const restricted = retain(previous.prepared)
        try { await mount(agent, restricted, [], '', new Map(), previous.dependencies) }
        catch (error) {
          await release(agent.id, agent)
          failures.push({ error: new Error(`Agent ${agent.id} 撤回能力失败，已释放旧装配`, { cause: error }) })
        }
      }
    }
    const current = mounts.currentFor(agent)
    const goodSnapshot = good === undefined ? undefined : new Map(good)
    return { agent, prepared: retain(prepared),
      previous: current === undefined ? undefined : { ...current }, goodSnapshot }
  }
  type Candidate = NonNullable<Awaited<ReturnType<typeof prepareAgent>>>

  async function publishAgent(candidate: Candidate, batch: Batch) {
    const { stamp, signatureSnapshot, observed, failures, stale, batchCurrent } = batch
    while (true) {
      try {
        await mount(candidate.agent, candidate.prepared, duplicateDedupeIdentities(candidate.prepared), stamp, signatureSnapshot, observed,
          () => { if (!batchCurrent()) throw stale })
        break
      } catch (error) {
        const sourceIds = error !== null && typeof error === 'object'
          ? 'sourceModuleIds' in error && Array.isArray(error.sourceModuleIds) ? error.sourceModuleIds
            : 'sourceModuleId' in error ? [error.sourceModuleId] : [] : []
        const failed = candidate.prepared.filter(item => sourceIds.includes(item.moduleId))
        if (failed.length === 0) throw error
        for (const item of failed) {
          failures.push({ moduleId: item.moduleId, error: new Error(`模块 ${item.moduleId}（Agent ${candidate.agent.id}）发布失败：${failureReason(error)}`, { cause: error }) })
          reject(candidate.agent, item, error)
        }
        candidate.prepared = candidate.prepared.flatMap(item => {
          if (!failed.includes(item)) return [item]
          const fallback = lastGood.get(candidate.agent)?.get(item.moduleId)
          return fallback !== undefined && fallback !== item ? [fallback] : []
        })
        validatePrepared(candidate.agent, candidate.prepared)
      }
    }
  }

  async function restoreAgents(changed: Candidate[], error: unknown) {
    const restoreErrors: unknown[] = []
    for (const { agent, previous, goodSnapshot } of changed.reverse()) {
      if (!active || disposed.has(agent)) continue
      try {
        if (goodSnapshot === undefined) lastGood.delete(agent)
        else lastGood.set(agent, new Map(goodSnapshot))
        if (mountRecoveryFailed(error) && !mounts.currentFor(agent)) continue
        if (previous?.agent === agent) await mount(agent, previous.prepared, [], previous.stamp, previous.content, previous.dependencies)
        else await release(agent.id, agent)
      } catch (restoreError) {
        restoreErrors.push(restoreError)
        try { await release(agent.id, agent) } catch (cleanupError) { restoreErrors.push(cleanupError) }
      }
    }
    if (restoreErrors.length > 0) {
      throw new AggregateError([error, ...restoreErrors],
        `切换装配失败（${failureReason(error)}），且恢复原有装配也失败（${restoreErrors.map(failureReason).join('；')}）`)
    }
  }

  function acceptGenerations(prepared: PreparedAssembly[], definitions: Batch['definitions']) {
    for (const item of prepared) {
      const source = definitions.get(item.moduleId), input = sourceInputs.get(item)
      if (source && 'generation' in source && input?.signature === source.signature) input.generation = source.generation
    }
  }

  async function commitPublication(batch: Batch, { processCandidates }: ProcessPlan, candidates: Candidate[]) {
    const { ids, batchCurrent, definitions, stamp, accept, observed } = batch
    for (const [id, item] of processCandidates) {
      if (item === null && !processSources.has(id)) continue
      let accepted = false
      await processControls.publish(id, item, () => accepted = active && batchCurrent())
      if (!active || !accepted) return false
      if (item === null) processSources.delete(id)
      else processSources.set(id, item)
      if (!batchCurrent()) return false
    }
    const retiring = processControls.retain(ids)
    if (retiring) {
      await retiring
      if (!active) return false
      if (!batchCurrent()) return false
    }
    for (const id of processSources.keys()) if (!definitions.has(id)) processSources.delete(id)
    processStamp = stamp
    accept(definitions)
    publicationDependencies = observed
    watchSources()
    for (const { prepared } of candidates) acceptGenerations(prepared, definitions)
    return true
  }

  const replace = async (targets: readonly Agent[], retry: Retry = false, attempt = 0,
    expected?: Expected, moduleIds?: readonly string[]): Promise<boolean> => {
    const batch = beginReplacement(targets, expected, moduleIds)
    const { live, affected, batchCurrent, stale } = batch
    const retryChanged = (): Promise<boolean> => {
      if (attempt < 3) return replace(targets, retry, attempt + 1, expected, moduleIds)
      publication.schedule()
      throw stale
    }
    const plan = await prepareProcess(batch)
    if (!batchCurrent()) return retryChanged()
    if (!await withdrawInvalid(batch, plan)) return retryChanged()
    const candidates: Candidate[] = []
    for (const agent of affected) {
      const candidate = await prepareAgent(agent, batch, retry)
      if (!candidate) return retryChanged()
      candidates.push(candidate)
    }
    if (!batchCurrent()) return retryChanged()
    for (const item of candidates.flatMap(candidate => candidate.prepared)) {
      for (const message of item.warnings) warnOnce(message)
    }
    if (!active) return false
    await mounts.initialize()
    if (!batchCurrent()) return retryChanged()
    for (const { agent, prepared } of candidates) validatePrepared(agent, prepared)
    validateCrossModuleGroups([...plan.processCandidates.values()].filter((source): source is PreparedAssembly => source !== null))
    const changed: Candidate[] = []
    try {
      for (const candidate of candidates) {
        if (!active || disposed.has(candidate.agent)) continue
        changed.push(candidate)
        await publishAgent(candidate, batch)
        await new Promise<void>(resolve => setImmediate(resolve))
        if (!batchCurrent()) throw stale
      }
    } catch (error) {
      await restoreAgents(changed, error)
      if (error === stale) return retryChanged()
      throw error
    }
    if (!active) return false
    if (!await commitPublication(batch, plan, candidates)) return active ? retryChanged() : false
    const checkedAllAgents = affected.length === live.length
    if (batch.failures.length > 0) throw new PartialPublicationError(batch.failures, checkedAllAgents)
    return checkedAllAgents
  }
  const install = async (agent: Agent): Promise<void> => {
    knownAgents.add(agent)
    if (!active || disposed.has(agent) || mounts.currentFor(agent) !== undefined) return
    try { await replace([agent]) } finally { isCurrentPublication = undefined }
  }
  const publication = createPublicationQueue({
    warn: message => warn(message),
    publish: (moduleIds, retry, expected) => serial(async () => {
      if (!active) return
      const known = new Set<Agent>([...(ctx.get('agents')?.list() ?? []), ...knownAgents, ...mounts.agents()])
      if (moduleIds === undefined) {
        adoptingDeferred = deferredRules.size > 0
        deferredRules.clear()
      } else for (const id of moduleIds) if (deferredRules.delete(id)) adoptingDeferred = true
      const publish = () => replace([...known], retry, 0, expected, moduleIds)
      try {
        return expected ? await withModuleLock(options.moduleRoot, expected.id, publish) : await publish()
      }
      finally { adoptingDeferred = false; isCurrentPublication = undefined }
    }),
  })
  const activeAgents = (): Agent[] => [...new Set<Agent>([...(ctx.get('agents')?.list() ?? []), ...knownAgents])]
    .filter(agent => !disposed.has(agent))
  async function refresh(scope: 'batch' | 'module', moduleId?: string, expectedGeneration?: string) {
    if (!active) throw new Error('运行时配装已释放')
    try {
      if (moduleId === undefined || expectedGeneration === undefined) await publication.flush(moduleId, true)
      else await publication.flushVersion(moduleId, expectedGeneration)
    } catch (error) {
      if (error instanceof ModuleWriteError && error.code === 'rules-conflict') throw error
      const causes = scope === 'module' && error instanceof PartialPublicationError && !error.byModule.has(undefined)
        ? error.byModule.get(moduleId)?.map(issue => issue.error)
        : [error]
      if (!causes) return
      throw new AggregateError(causes, `运行时配装更新失败：${causes.map(failureReason).join('；')}`)
    }
  }
  let lastReadError: string | undefined
  const ensureFresh = async (agent: Agent): Promise<void> => {
    if (!active || disposed.has(agent) || !knownAgents.has(agent)) return
    try {
      for (const id of deferredRules) publication.schedule(id)
      await publication.flush(undefined, false)
      await pending
      const ids = readAssemblyModuleIds()
      watchSources()
      const stamp = assemblyStamp(ids)
      const current = mounts.currentFor(agent)
      const dependenciesUnchanged = current !== undefined && mountedDependenciesCurrent(current)
      if (current?.stamp !== stamp || !dependenciesUnchanged) {
        const definitions = dependenciesUnchanged ? readDefinitions(ids) : undefined
        if (current !== undefined && definitions !== undefined && unchanged(definitions, current.content)) {
          current.stamp = stamp
          acceptGenerations(current.prepared, definitions)
        } else { publication.schedule(); await publication.flush(undefined, false) }
      }
      lastReadError = undefined
    } catch (error) {
      const message = failureReason(error)
      if (message !== lastReadError) warn(error)
      lastReadError = message
    }
  }

  const listeners = [
    mounts.attachToolSteps(agent => knownAgents.has(agent), ensureFresh),
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      if (deferredRules.size > 0 || adoptingDeferred) await ensureFresh(agent)
      return next()
    }, { prepend: true }),
    ctx.on('agent/created', async ({ agent }) => {
      await serial(async () => {
        try {
          await install(agent)
        } catch (error) {
          warn(error)
        }
      })
      return undefined
    }),
    ctx.on('agent/disposed', ({ agent }) => {
      disposed.add(agent)
      knownAgents.delete(agent)
      void serial(() => release(agent.id, agent)).catch(warn)
    }),
  ]
  const dispose = ctx.effect(() => async () => {
    active = false
    for (const remove of listeners) remove()
    for (const [file, listener] of watched) unwatchFile(file, listener)
    watched.clear()
    snapshots.clear()
    knownAgents.clear()
    deferredRules.clear()
    processControls.withdraw()
    processSources.clear()
    publicationDependencies = new Map()
    await publication.dispose()
    await pending
    await processControls.dispose()
    await mounts.dispose()
  }, 'prompt-tool assembly runtime')
  let existing: readonly Agent[] = []
  try { existing = ctx.get('agents')?.list() ?? [] } catch (error) { warn(error) }
  if (existing.length === 0) publication.schedule()
  else {
    for (const agent of existing) knownAgents.add(agent)
    void serial(async () => {
      try { await replace(existing) } finally { isCurrentPublication = undefined }
    }).catch(warn)
  }
  return {
    settled: async () => {
      let previous: Promise<void>
      do {
        await mounts.settled()
        await publication.settled()
        previous = pending
        await previous
      } while (previous !== pending)
    },
    moduleIds: mounts.moduleIds,
    capabilityStatus: moduleId => activeAgents().flatMap(agent => {
      const current = mounts.currentFor(agent)
      const source = current?.prepared.find(item => item.moduleId === moduleId)
      if (!current || !source) return []
      const statuses = current.registrations.describe(source)
      if (source.plan.length || source.declaresRules) statuses.push({
        use: 'plugin.rules', source: moduleId, agentId: agent.id,
        state: source.ruleAudiences.has(isDelegated(agent.session) ? 'subagent' : 'main') ? 'mounted' : 'disabled',
      })
      return statuses
    }),
    ruleDiagnostics: () => active ? ruleDiagnostics.snapshot() : emptyRuleDiagnostics(),
    schedule: moduleId => {
      if (!active) return
      if (moduleId !== undefined) deferredRules.delete(moduleId)
      publication.schedule(moduleId)
    },
    adoptAtNextRequest: moduleId => {
      if (!active) return false
      if (options.enabledModules().includes(moduleId)) deferredRules.add(moduleId)
      return true
    },
    publicationFailures: publication.failures,
    moduleGenerations: moduleId => {
      const enabled = options.enabledModules().includes(moduleId)
      return activeAgents().flatMap(agent => {
        const current = mounts.currentFor(agent)
        const item = current?.prepared.find(source => source.moduleId === moduleId)
        if (!enabled && item === undefined) return []
        const generation = item && current?.registrations.ready(item) ? sourceInputs.get(item)?.generation : undefined
        return [{ agentId: agent.id, ...(generation === undefined ? {} : { generation }) }]
      })
    },
    refresh: (id, generation) => refresh('batch', id, generation),
    refreshModule: (id, generation) => refresh('module', id, generation),
    dispose,
  }
}
