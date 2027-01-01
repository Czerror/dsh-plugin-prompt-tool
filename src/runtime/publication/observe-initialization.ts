import type { Context, Fiber } from '@deepseek-ai/cordis'
import { settleOptionalFiber } from '../../internal/settle-optional-fiber.ts'

interface InitializationOwner {
  ready(): void
  failed(error: unknown): void
}

export function createModuleInitialization(ctx: Context) {
  type Group = { fibers: Map<number, Fiber>; owner: InitializationOwner; active: boolean; failed: boolean }
  const groups = new Map<number, Group>()
  const groupFor = (fiber: Fiber) => fiber.isDisposed ? undefined : groups.get(fiber.id)
  const tasks = new Map<Promise<void>, Group>()
  const pruneDisposed = (group: Group): void => {
    for (const [id, fiber] of group.fibers) if (fiber.isDisposed) {
      group.fibers.delete(id)
      groups.delete(id)
    }
  }
  const check = (group: Group): void => {
    if (!group.active || group.failed) return
    pruneDisposed(group)
    const task = Promise.resolve().then(async () => {
      await Promise.all([...group.fibers.values()].filter(fiber => !fiber.isDisposed).map(settleOptionalFiber))
      if (!group.active || group.failed) return
      pruneDisposed(group)
      if ([...group.fibers.values()].every(fiber => fiber.isReady)) group.owner.ready()
    }).catch((error: unknown) => {
      if (!group.active || group.failed) return
      group.failed = true
      group.owner.failed(error)
    }).finally(() => { tasks.delete(task) })
    tasks.set(task, group)
  }
  const listeners = [
    ctx.on('internal/plugin', fiber => {
      const group = groupFor(fiber.parent.fiber)
      if (group === undefined || !group.active) return
      if (fiber.isDisposed) { pruneDisposed(group); return }
      group.fibers.set(fiber.id, fiber)
      groups.set(fiber.id, group)
      check(group)
    }, { global: true }),
    ctx.on('internal/status', fiber => {
      const group = groupFor(fiber.isDisposed ? fiber.parent.fiber : fiber)
      if (group !== undefined) check(group)
    }, { global: true }),
  ]
  ctx.effect(() => () => {
    for (const group of groups.values()) group.active = false
    groups.clear()
    for (const off of listeners) off()
  }, 'prompt-tool module initialization')
  return {
    observe(root: Fiber, owner: InitializationOwner): () => void {
      if (root.isDisposed) return () => {}
      const group: Group = { fibers: new Map([[root.id, root]]), owner, active: true, failed: false }
      groups.set(root.id, group)
      check(group)
      return () => {
        group.active = false
        for (const id of group.fibers.keys()) groups.delete(id)
        for (const [task, owner] of tasks) if (owner === group) tasks.delete(task)
      }
    },
    async settled(roots?: readonly Fiber[]): Promise<void> {
      const selected = roots === undefined ? undefined : new Set(roots.map(groupFor))
      while (true) {
        const pending = [...tasks].filter(([, group]) => group.active && (selected === undefined || selected.has(group))).map(([task]) => task)
        if (pending.length === 0) return
        await Promise.all(pending)
      }
    },
  }
}
