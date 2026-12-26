import { enabledModuleIds } from './config-store.ts'
import { assertModuleDirectory } from './module-install.ts'
import { placementRevision, type RuleEditSession } from './module-edit-session.ts'
import { readWorkbenchDefinitions } from './module-snapshot.ts'
import { assertModuleDefinitionCurrent, loadModuleDefinition, prepareModuleChanges } from './module-slices.ts'
import { nextModuleConfigSequence } from './module-projection.ts'
import type { ModuleDefinitionSnapshot } from './module-slices.ts'
import { ModuleWriteError, revisionOf } from './module-write.ts'
import { assertSafeConfigId } from './prompt-configs.ts'
import { compareModuleConfigOrder, configIdentityKey, ruleOrderFields } from '../shared/module-config-order.ts'
import type { ModuleConfigIdentity, ModuleConfigMove, ModuleConfigOrderEntry, ModuleConfigOrderSnapshot } from '../shared/module-config-order.ts'

interface ModuleOrderInput {
  moduleId: string
  dir: string
  snapshot: ModuleDefinitionSnapshot
  saved: Record<string, number>
  entries: ModuleConfigOrderEntry[]
}

export class ModuleConfigOrderError extends Error {
  readonly status: 400 | 409
  readonly code: string
  constructor(message: string, conflict = false) {
    super(message)
    this.status = conflict ? 409 : 400
    this.code = conflict ? 'module-config-order-conflict' : 'module-config-order-invalid'
  }
}

export function readConfigOrder(value: unknown): Record<string, number> {
  if (value === undefined) return Object.create(null) as Record<string, number>
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('configOrder 必须是配置卡序号对象')
  for (const [id, sequence] of Object.entries(value)) {
    assertSafeConfigId(id)
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error(`配置卡 ${id} 的序号必须是非负安全整数`)
  }
  return Object.assign(Object.create(null), value) as Record<string, number>
}

function orderInput(moduleId: string, snapshot: ModuleDefinitionSnapshot): ModuleOrderInput {
  const saved = Object.assign(readConfigOrder(snapshot.source.configOrder), snapshot.configOrder)
  const cards = snapshot.rules
  const seen = new Set<string>()
  const entries = cards.map((card, index): ModuleConfigOrderEntry => {
    assertSafeConfigId(card.id)
    if (seen.has(card.id)) throw new Error(`模块 ${moduleId} 存在重复配置卡：${card.id}`)
    seen.add(card.id)
    const sequence = snapshot.configOrder[card.id] ?? index * 10
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error(`配置卡 ${card.id} 的文件序号无效`)
    return { moduleId, configId: card.id, name: card.name ?? card.id, sequence, enabled: card.enabled !== false, ...ruleOrderFields(card) }
  })
  return { moduleId, dir: snapshot.dir, snapshot, saved, entries }
}

function orderIds(root: string, moduleId?: string) {
  return moduleId === undefined ? [...new Set(enabledModuleIds(root))].sort() : [moduleId]
}

function readInputs(root: string, moduleId?: string, previous?: ReadonlyMap<string, ModuleDefinitionSnapshot>): ModuleOrderInput[] {
  return orderIds(root, moduleId).map(id => orderInput(id, loadModuleDefinition(assertModuleDirectory(root, id), previous?.get(id))))
}

export function orderRevision(versions: Array<{ moduleId: string; settings: string; placement: string }>): string {
  return revisionOf(JSON.stringify(versions.map(({ moduleId, settings, placement }) => [moduleId, settings, placement])))
}

function snapshotOf(inputs: ModuleOrderInput[], session?: RuleEditSession): ModuleConfigOrderSnapshot {
  const versions = inputs.map(({ moduleId, snapshot }) => {
    const placement = placementRevision(snapshot)
    session?.capture(snapshot, placement)
    return { moduleId, settings: snapshot.revisions.settings, placement }
  })
  return { revision: orderRevision(versions), entries: inputs.flatMap(input => input.entries).sort(compareModuleConfigOrder) }
}

export function readModuleConfigOrder(root: string, moduleId?: string, session?: RuleEditSession,
  previous?: ReadonlyMap<string, ModuleDefinitionSnapshot>): ModuleConfigOrderSnapshot {
  return snapshotOf(readInputs(root, moduleId, previous), session)
}

export async function readWorkbenchOrder(root: string, moduleId: string | undefined, session: RuleEditSession) {
  const ids = orderIds(root, moduleId)
  try {
    const snapshots = await readWorkbenchDefinitions(ids.map(id => assertModuleDirectory(root, id)))
    if (ids.join('\0') !== orderIds(root, moduleId).join('\0')) throw new ModuleConfigOrderError('启用模块已变化，请重新读取排序', true)
    return snapshotOf(snapshots.map((snapshot, index) => orderInput(ids[index]!, snapshot)), session)
  } catch (error) {
    if (error instanceof ModuleWriteError && error.status === 409) throw new ModuleConfigOrderError('模块版本已变化，请重新读取排序', true)
    throw error
  }
}

function writeOrders(root: string, inputs: ModuleOrderInput[], orders: Map<string, Record<string, number>>): string[] {
  const changes = inputs.flatMap(input => {
    const next = orders.get(input.moduleId)
    if (next === undefined || Object.entries(next).every(([id, value]) => input.saved[id] === value)) return []
    const source = input.snapshot.source
    const configOrder = { ...input.saved, ...next }
    return [{ ...input, commit: prepareModuleChanges(input.snapshot, { ...source, configOrder }) }]
  })
  const written: Array<{ change: typeof changes[number]; revision: string }> = []
  try {
    for (const change of changes) {
      if (assertModuleDirectory(root, change.moduleId) !== change.dir) throw new ModuleConfigOrderError('模块版本已变化，请重新读取排序', true)
      if (changes.length > 1) assertModuleDefinitionCurrent(change.snapshot)
    }
    for (const change of changes) {
      const committed = change.commit()
      written.push({ change, revision: committed.revision })
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const { change, revision } of written.reverse()) {
      try {
        const current = loadModuleDefinition(change.dir)
        if (current.revision !== revision) throw new Error('排序恢复时模块再次变化')
        prepareModuleChanges(current, change.snapshot.source)()
      } catch (restoreError) { failures.push(restoreError) }
    }
    if (failures.length > 0) throw new AggregateError([error, ...failures], '排序失败，部分模块无法安全恢复；未覆盖外部修改', { cause: error })
    if (error instanceof ModuleWriteError && error.code === 'rules-conflict') throw new ModuleConfigOrderError('模块版本已变化，请重新读取排序', true)
    throw error
  }
  return changes.map(change => change.moduleId)
}

export function appendModuleConfigOrder(root: string, moduleId: string, snapshots: ReadonlyMap<string, ModuleDefinitionSnapshot>): string[] {
  const others = [...snapshots].filter(([id]) => id !== moduleId).map(([id, snapshot]) => orderInput(id, snapshot))
  const input = orderInput(moduleId, snapshots.get(moduleId)!)
  const used = new Set(others.flatMap(item => item.entries.map(entry => entry.sequence)))
  let next: number | undefined
  const assigned: Record<string, number> = Object.create(null)
  const collision = input.entries.some(entry => input.saved[entry.configId] !== undefined && used.has(input.saved[entry.configId]!))
  for (const entry of [...input.entries].sort(compareModuleConfigOrder)) {
    let sequence = input.saved[entry.configId]
    if (collision || sequence === undefined || used.has(sequence)) {
      next ??= nextModuleConfigSequence(input.saved, [...used])
      if (!Number.isSafeInteger(next)) throw new ModuleWriteError('配置卡排序序号超出安全整数范围')
      sequence = next
      next += 10
    }
    used.add(sequence)
    assigned[entry.configId] = sequence
  }
  return writeOrders(root, [input], new Map([[moduleId, assigned]]))
}

export function reservedConfigSequences(root: string, moduleId: string): number[] {
  return enabledModuleIds(root)
    .filter((id) => id !== moduleId)
    .flatMap((id) => {
      try {
        return Object.values(loadModuleDefinition(assertModuleDirectory(root, id)).configOrder)
      } catch {
        return []
      }
    })
}

function exchangeTiedEntries(current: ModuleConfigOrderSnapshot, move: ModuleConfigMove) {
  const entries = current.entries.map(({ moduleId, configId }) => ({ moduleId, configId }))
  const indexOf = ({ moduleId, configId }: ModuleConfigIdentity) =>
    entries.findIndex(entry => entry.moduleId === moduleId && entry.configId === configId)
  const source = indexOf(move[0]), target = indexOf(move[1])
  if (source < 0 || target < 0) throw new ModuleConfigOrderError('排序配置卡集合已变化', true)
  ;[entries[source], entries[target]] = [entries[target]!, entries[source]!]
  return entries
}

export function saveModuleConfigOrder(root: string, expectedRevision: string,
  requested: ModuleConfigIdentity[] | { tiedMove: ModuleConfigMove }, moduleId?: string) {
  const inputs = readInputs(root, moduleId)
  const current = snapshotOf(inputs)
  if (expectedRevision !== current.revision) throw new ModuleConfigOrderError('模块版本已变化，请重新读取排序', true)
  const entries = Array.isArray(requested) ? requested : exchangeTiedEntries(current, requested.tiedMove)
  if (entries.length !== current.entries.length) throw new ModuleConfigOrderError('排序配置卡集合已变化', true)
  const known = new Set(current.entries.map(configIdentityKey))
  const orders = new Map<string, Record<string, number>>()
  for (const [index, entry] of entries.entries()) {
    if (entry === null || typeof entry !== 'object' || typeof entry.moduleId !== 'string' || typeof entry.configId !== 'string'
      || Object.keys(entry).some(key => key !== 'moduleId' && key !== 'configId') || !known.delete(configIdentityKey(entry))) throw new ModuleConfigOrderError('排序包含未知或重复配置卡')
    let values = orders.get(entry.moduleId)
    if (values === undefined) { values = Object.create(null) as Record<string, number>; orders.set(entry.moduleId, values) }
    values[entry.configId] = moduleId === undefined ? index * 10 : current.entries[index]!.sequence
  }
  const changedIds = writeOrders(root, inputs, orders)
  return { changedIds, previous: new Map(inputs.map(input => [input.moduleId, input.snapshot])) }
}
