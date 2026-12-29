import { AsyncLocalStorage } from 'node:async_hooks'
import type { SOUL_READ_LEVELS } from '../shared/rules.ts'
import type { RetrievalSession } from './module-retrieval.ts'
import type { History as RegisteredHistory } from './soul-binding.ts'
import { publicEventSequences, retrievalEventRevision } from './soul-events.ts'
import { revisionOf } from './module-write.ts'

type SoulLevel = typeof SOUL_READ_LEVELS[number]
export interface SoulAccess { memory: SoulLevel; evidence: SoulLevel }
export type LoadSoulSession = (id: string, signal?: AbortSignal, userSeqs?: ReadonlySet<number>) => Promise<RetrievalSession | undefined>
interface EvidenceSelection {
  search?: boolean; reference?: boolean; candidates?: boolean; recordSources?: ReadonlySet<string>
  temporary?: readonly RegisteredHistory[]
  permissions?: SoulAccess; key: string; sessionId: string; sessionIds?: ReadonlySet<string>; histories: readonly History[]; live?: readonly string[]
}
interface Reference { version: string; public: boolean }
type History = { id: string; sessionId: string; seqs: readonly number[]; versions: readonly string[] }
interface Operation { active: boolean; keys: Set<string>; scopes: Map<string, EvidenceSelection>; histories: Map<string, History[]>; references: Map<string, Map<number, Reference>>; selected: Map<string, Set<number>>; signal: AbortSignal; parent?: Operation }

function optionalHistory(operation: Operation, id: string, partial: boolean) {
  for (const scope of operation.scopes.values()) {
    if (scope.sessionId === id) return false
    if (scope.candidates && !scope.live?.includes(id)) continue
    if (!scope.search && !(partial && scope.reference)) return false
  }
  return true
}

export function createSoulEvidence(loadSession: LoadSoulSession | undefined,
  checkVersions: (histories: readonly History[], references: ReadonlyMap<number, Reference>) => Promise<void>,
  sourceAvailability: (id: string, available: boolean) => void) {
  const storage = new AsyncLocalStorage<Operation>()
  const lifetime = new AbortController()
  const operations = new Set<Operation>()
  const materials = new Map<string, { bytes: number; users: number; value?: Reference }>()
  let bytes = 1, referenceCount = 0
  const admissions: Array<() => boolean> = []
  const advance = () => { while (admissions[0]?.()) admissions.shift() }
  const identity = (id: string, seq: number) => JSON.stringify(['r', id, seq])
  const weight = (id: string, seq: number) => Buffer.byteLength(JSON.stringify(['r', id, seq, '0'.repeat(64), 0])) + 1
  const reserve = (selected: Map<string, Set<number>>, keys: Set<string>, signal: AbortSignal): Promise<() => void> => {
    const rows = [...selected].flatMap(([id, seqs]) => [...seqs].map(seq => ({ key: identity(id, seq), bytes: weight(id, seq), reference: true })))
    const count = rows.length
    for (const key of keys) rows.push({ key: JSON.stringify(['s', key]), bytes: Buffer.byteLength(JSON.stringify(['s', key])) + 1, reference: false })
    for (const id of selected.keys()) rows.push({ key: JSON.stringify(['h', id]), bytes: Buffer.byteLength(JSON.stringify(['h', id])) + 1, reference: false })
    if (count > 100000 || 1 + rows.reduce((sum, row) => sum + row.bytes, 0) > 8 * 1024 * 1024) return Promise.reject(new Error('本次证据工作集超出预算，请缩小范围后重试'))
    return new Promise((resolve, reject) => {
      let finished = false
      const abort = () => {
        if (finished) return
        finished = true; signal.removeEventListener('abort', abort)
        const index = admissions.indexOf(admit)
        if (index >= 0) admissions.splice(index, 1)
        reject(signal.reason); advance()
      }
      const admit = () => {
        if (signal.aborted) { abort(); return false }
        const missing = rows.filter(row => !materials.has(row.key))
        if (referenceCount + missing.filter(row => row.reference).length > 100000 || bytes + missing.reduce((sum, row) => sum + row.bytes, 0) > 8 * 1024 * 1024) return false
        finished = true; signal.removeEventListener('abort', abort)
        for (const row of rows) {
          const material = materials.get(row.key)
          if (material) material.users++
          else { materials.set(row.key, { bytes: row.bytes, users: 1 }); bytes += row.bytes; if (row.reference) referenceCount++ }
        }
        let released = false
        resolve(() => {
          if (released) return
          released = true
          for (const row of rows) {
            const material = materials.get(row.key)!
            if (--material.users === 0) { materials.delete(row.key); bytes -= material.bytes; if (row.reference) referenceCount-- }
          }
          advance()
        })
        return true
      }
      admissions.push(admit); signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort(); else advance()
    })
  }
  type Loading = { controller: AbortController; users: number; started: boolean; promise: Promise<RetrievalSession | undefined>; start: () => void }
  const loading = new Map<string, Loading>()
  const pendingLoads: Loading[] = []
  let runningLoads = 0
  const startLoads = () => {
    while (runningLoads < 2 && pendingLoads.length) {
      const task = pendingLoads.shift()!
      if (!task.controller.signal.aborted) { task.started = true; runningLoads++; task.start() }
    }
  }
  const read = async (id: string, signal: AbortSignal, operation?: Operation) => {
    signal.throwIfAborted(); lifetime.signal.throwIfAborted()
    // 只有已登记的非根材料可按序号读取，不能用片段判断最新用户消息。
    const seqs = operation && [...operation.scopes.values()].every(scope => scope.recordSources && !scope.live?.includes(id))
      ? operation.selected.get(id) : undefined
    const loadKey = JSON.stringify([id, seqs && [...seqs]])
    let task = loading.get(loadKey)
    if (!task) {
      const controller = new AbortController()
      let start!: () => void
      const promise = new Promise<RetrievalSession | undefined>((resolve, reject) => {
        start = () => {
          void Promise.resolve().then(() => loadSession?.(id, controller.signal, seqs)).then(session => {
            controller.signal.throwIfAborted()
            if (loading.get(loadKey) === created) loading.delete(loadKey)
            const events = session?.snapshotEvents()
            return session && events ? { id: session.id, header: session.header, snapshotEvents: () => events } : undefined
          }).then(resolve, reject).finally(() => {
            if (loading.get(loadKey) === created) loading.delete(loadKey)
            runningLoads--; startLoads()
          })
        }
        controller.signal.addEventListener('abort', () => { if (!created.started) reject(controller.signal.reason) }, { once: true })
      })
      const created: Loading = { controller, users: 0, started: false, promise, start }
      task = created; loading.set(loadKey, task); pendingLoads.push(task)
    }
    task.users++; startLoads()
    try { return await wait(task.promise, signal) }
    finally {
      if (--task.users === 0) {
        if (loading.get(loadKey) === task) loading.delete(loadKey)
        task.controller.abort(new Error('历史装载已无消费者'))
        const index = pendingLoads.indexOf(task)
        if (index >= 0) pendingLoads.splice(index, 1)
      }
    }
  }
  const current = () => {
    lifetime.signal.throwIfAborted()
    const operation = storage.getStore()
    if (!operation) throw new Error('当前操作证据未准备或已释放')
    for (let scope: Operation | undefined = operation; scope; scope = scope.parent) {
      if (!scope.active) throw new Error('当前操作证据未准备或已释放')
      scope.signal.throwIfAborted()
    }
    return operation
  }
  const wait = async <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted()
    let abort!: () => void
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      })])
    } finally { signal.removeEventListener('abort', abort) }
  }
  const capture = async (operation: Operation, id: string, session: RetrievalSession | undefined) => {
    current()
    if (!session || session.id !== id) throw new Error('授权会话证据暂不可用')
    const seqs = operation.selected.get(id)
    if (!seqs) throw new Error('嵌套读取需要额外材料，请结束当前证据操作后重试')
    const events = session.snapshotEvents(), visible = publicEventSequences(events, 0, seqs)
    const references = new Map<number, Reference>()
    let changed = false
    for (const event of events) if (seqs.has(event.seq)) {
      const value = { version: retrievalEventRevision(event), public: visible.has(event.seq) }
      const material = materials.get(identity(id, event.seq))!
      if (material.value && (material.value.version !== value.version || material.value.public !== value.public)) changed = true
      material.value ??= Object.freeze(value)
      references.set(event.seq, changed ? value : material.value)
    }
    await checkVersions(operation.histories.get(id) ?? [], references)
    current()
    if (changed) throw new Error('原始证据已变化，请释放当前操作后重新准备')
    const complete = references.size === seqs.size
    sourceAvailability(id, complete)
    const previous = operation.references.get(id)
    if (!complete && (!optionalHistory(operation, id, true) || previous && [...previous.keys()].some(seq => !references.has(seq)))) {
      throw new Error('授权原始事件缺失，本次证据暂不可用')
    }
    operation.references.set(id, references)
  }
  return {
    async loadRaw(id: string, signal?: AbortSignal): Promise<RetrievalSession | undefined> {
      const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      return read(id, combined)
    },
    assert(key: string) {
      const scope = current().scopes.get(key)
      if (!scope) throw new Error('当前操作未准备该会话作用域')
      return scope
    },
    reference(id: string, seq: number): Reference | undefined { return current().references.get(id)?.get(seq) },
    includes(id: string, seq: number): boolean { return current().selected.get(id)?.has(seq) ?? false },
    histories<T extends History>(rows: readonly T[]) {
      const operation = current()
      let byId: Map<string, T> | undefined
      const checked = new Map<string, { source: T; version: string; valid: boolean }>()
      return (id: string) => {
        current()
        if (!operation.active) throw new Error('当前操作证据未准备或已释放')
        byId ??= new Map(rows.map(row => [row.id, row]))
        const source = byId.get(id)
        if (!source) return undefined
        let result = checked.get(id)
        if (!result) {
          let version: string | undefined, valid: boolean | undefined
          result = {
            source,
            get version() { return version ??= revisionOf(JSON.stringify(source)) },
            get valid() { return valid ??= source.seqs.every((seq, index) => operation.references.get(source.sessionId)?.get(seq)?.version === source.versions[index]) },
          }
          checked.set(id, result)
        }
        return result
      }
    },
    async verify(): Promise<void> {
      const operation = current()
      for (const [id, seqs] of operation.selected) {
        const expected = operation.references.get(id)
        if (!expected || !seqs.size) continue
        const session = await read(id, operation.signal, operation)
        await capture(operation, id, session)
        const actual = operation.references.get(id)!
        if ([...seqs].some(seq => expected.get(seq)?.version !== actual.get(seq)?.version || expected.get(seq)?.public !== actual.get(seq)?.public)) throw new Error('原始证据已变化，请重新准备')
      }
      current()
    },
    async load(id: string, signal?: AbortSignal): Promise<RetrievalSession | undefined> {
      const operation = current()
      const combined = signal ? AbortSignal.any([signal, operation.signal]) : operation.signal
      if (!operation.selected.has(id)) throw new Error('嵌套读取需要额外材料，请结束当前证据操作后重试')
      const session = await read(id, combined, operation)
      await capture(operation, id, session)
      return session
    },
    async run<T>(selections: readonly EvidenceSelection[], signal: AbortSignal | undefined, callback: () => T | Promise<T>): Promise<T> {
      lifetime.signal.throwIfAborted(); signal?.throwIfAborted()
      const parent = storage.getStore()
      const selected = new Map<string, Set<number>>()
      const histories = new Map<string, History[]>()
      const scopes = new Map(selections.map(selection => [selection.key, selection]))
      for (const selection of selections) for (const id of selection.live ?? []) selected.set(id, new Set())
      for (const selection of selections) for (const history of selection.histories) {
        let rows = histories.get(history.sessionId)
        if (!rows) { rows = []; histories.set(history.sessionId, rows) }
        rows.push(history)
        let seqs = selected.get(history.sessionId)
        if (!seqs) { seqs = new Set(); selected.set(history.sessionId, seqs) }
        for (const seq of history.seqs) seqs.add(seq)
      }
      // 临时事件只在本次读取中校验，不纳入持久冲突表。
      for (const selection of selections) for (const row of selection.temporary ?? []) {
        selected.get(selection.sessionId)!.add(row.seqs[0]!)
      }
      if (parent) {
        current()
        if (selections.some(selection => !parent.scopes.has(selection.key)) || [...selected].some(([id, seqs]) => !parent.selected.has(id) || [...seqs].some(seq => !parent.selected.get(id)!.has(seq)))) throw new Error('嵌套读取需要额外材料，请结束当前证据操作后重试')
        const nested: Operation = { ...parent, parent, selected, scopes, histories, references: new Map(parent.references), active: true, signal: signal ? AbortSignal.any([parent.signal, signal]) : parent.signal }
        return storage.run(nested, async () => {
          try { return await wait(Promise.resolve().then(() => { current(); return callback() }), nested.signal) }
          finally { nested.active = false }
        })
      }
      const operation: Operation = { active: true, keys: new Set(scopes.keys()), scopes, histories, selected, references: new Map(), signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal }
      operations.add(operation)
      return storage.run(operation, async () => {
        let release: (() => void) | undefined
        try {
          release = await reserve(selected, operation.keys, operation.signal)
          for (const [id, seqs] of selected) {
            if (!seqs.size) continue
            let session: RetrievalSession | undefined
            try { session = await read(id, operation.signal, operation) }
            catch (error) {
              current()
              if (!optionalHistory(operation, id, false)) throw error
              sourceAvailability(id, false)
              continue
            }
            if (!session && loadSession && !selections.some(selection => selection.sessionId === id)) {
              sourceAvailability(id, false)
              continue
            }
            await capture(operation, id, session)
          }
          return await wait(Promise.resolve().then(callback), operation.signal)
        } finally {
          release?.()
          operation.active = false; operation.references.clear(); operation.selected.clear(); operation.keys.clear(); operations.delete(operation)
        }
      })
    },
    dispose() {
      lifetime.abort(new Error('知识库证据已释放'))
      for (const task of loading.values()) task.controller.abort(lifetime.signal.reason)
      for (const operation of operations) {
        operation.active = false; operation.references.clear(); operation.selected.clear(); operation.keys.clear()
      }
      operations.clear()
    },
  }
}
