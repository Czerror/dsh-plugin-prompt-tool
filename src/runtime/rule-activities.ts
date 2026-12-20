import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineDomain, domainTable, type DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { RULE_ACTIVITIES, type ActivityDefinition, type RuleActivities } from '../engine/session-activity.ts'
import { directoryKey, revisionOf } from '../host/module-write.ts'
import { readModuleVariables, subscribeModuleVariables } from '../host/module-variables.ts'
import { subscribeSessionVariables, type SessionVariableOwner } from '../host/session-variables.ts'
import { soulPermissions } from '../engine/soul-permissions.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import { createPushSessionActivityProducer, type SessionActivitiesService, type SessionActivityProducerItem } from './session-activities.ts'

const binding = z.object({ activityId: z.string(), state: z.string(), ruleId: z.string(), actionId: z.string() }).strict()
const schema = defineDomain({ name: 'prompt_tool_rule_activities', version: 1, tables: {
  bindings: domainTable(z.array(binding)),
} })
const address = (directory: string, sessionId?: string) => revisionOf(JSON.stringify([directoryKey(directory), sessionId]))
const same = (a: z.infer<typeof binding>, b: ActivityDefinition) => a.activityId === b.activityId
  && a.state === b.state && a.ruleId === b.ruleId && a.actionId === b.actionId

async function openBindings(facility: DomainFacility) {
  const domain = await facility.open(schema)
  const table = domain.table('bindings')
  const queue = createTargetQueue()
  const pending = new Set<Promise<boolean>>()
  let active = true
  return {
    read(key: string) { return table.get(key) ?? [] },
    async apply(key: string, spec: ActivityDefinition, check: () => boolean) {
      const work = queue.run(key, async () => {
        if (!active || !check()) return false
        const rows = table.get(key) ?? []
        const next = rows.filter(row => row.activityId !== spec.activityId || spec.state !== undefined && row.state !== spec.state)
        if (spec.clear) {
          if (rows.length === next.length) return false
        } else {
          if (rows.some(row => same(row, spec))) return false
          next.push({ activityId: spec.activityId, state: spec.state!, ruleId: spec.ruleId, actionId: spec.actionId })
        }
        await table.put(key, next)
        return true
      })
      pending.add(work)
      try { return await work } finally { pending.delete(work) }
    },
    async close() {
      active = false
      await Promise.allSettled(pending)
      await domain.close()
    },
  }
}

export function installRuleActivities(ctx: Context, moduleRoot: string, activities: SessionActivitiesService,
  modulesOf: (sessionId: string) => readonly string[], sessions: () => SessionVariableOwner | undefined) {
  const producer = createPushSessionActivityProducer({ id: 'module-activities' })
  const markOwners = new WeakMap<SessionActivityProducerItem, { agent: Agent; moduleId: string }>()
  const isMark = (spec: ActivityDefinition) => spec.variableScope === 'session' && spec.variable === 'soul.mark'
  const live = new Map<string, Set<ActivityDefinition & { agent: Agent }>>()
  const scheduled = new Set<string>()
  let store: Awaited<ReturnType<typeof openBindings>> | undefined
  let opening: Promise<void> | undefined

  function render(sessionId: string) {
    const items: SessionActivityProducerItem[] = []
    const variables = new Map<string, ReturnType<typeof readModuleVariables>>()
    const sessionValues = new Map<string, Record<string, string>>()
    const byKey = new Map<string, z.infer<typeof binding>[]>()
    if (store) for (const spec of live.get(sessionId) ?? []) {
      if (spec.clear || !modulesOf(sessionId).includes(spec.moduleId)) continue
      const directory = join(moduleRoot, spec.moduleId)
      const key = address(directory, spec.scope === 'session' ? sessionId : undefined)
      let rows = byKey.get(key)
      if (!rows) { rows = store.read(key); byKey.set(key, rows) }
      if (!rows.some(row => same(row, spec))) continue
      let value: string | undefined
      if (spec.variable) {
        try {
          let values
          if (spec.variableScope === 'session') {
            values = sessionValues.get(directory)
            if (!values) {
              const session = sessions()?.read(directory, sessionId)
              if (!session) continue
              values = session.variables
              sessionValues.set(directory, values)
            }
          } else {
            const snapshot = variables.get(directory) ?? readModuleVariables(directory)
            variables.set(directory, snapshot)
            values = snapshot[spec.variableScope]
          }
          if (!values || !Object.hasOwn(values, spec.variable)) continue
          value = values[spec.variable]
          if (value === undefined || !spec.test?.(value)) continue
        } catch { continue }
      }
      const { moduleId, activityId, state, status, name, label, exposeValue } = spec
      const text = [name, label, value].filter(Boolean).join(' · ')
      const item: SessionActivityProducerItem = { id: JSON.stringify([moduleId, spec.scope, activityId, state]), activityId, state, status, value, exposeValue,
        text, navigate: { kind: 'workbench', moduleId }, details: { title: name, statusText: label } }
      if (isMark(spec)) markOwners.set(item, spec)
      items.push(item)
    }
    if (items.length) producer.set(sessionId, items)
    else producer.clear(sessionId)
  }
  const refresh = (selected: (spec: ActivityDefinition) => boolean) => {
    for (const [session, declarations] of live) {
      if ([...declarations].some(selected)) render(session)
    }
  }

  ctx.effect(() => activities.registerProducer({
    ...producer.producer,
    list(sessionId) {
      return producer.producer.list(sessionId).filter(item => {
        const owner = markOwners.get(item)
        return !owner || soulPermissions(owner.agent, owner.moduleId).memory !== 'none'
      })
    },
  }))
  ctx.effect(() => subscribeModuleVariables((directory, scope) => {
    refresh(spec => !!spec.variable && (scope === 'global' ? spec.variableScope === 'global' || isMark(spec) : spec.moduleId === basename(directory)))
  }))
  ctx.effect(() => subscribeSessionVariables((_directory, sessionId) => {
    if (live.has(sessionId)) render(sessionId)
  }))
  ctx.inject(['storageDomain'], scope => {
    let current = true
    const ready = openBindings(scope.storageDomain).then(async next => {
      if (!current) return next.close()
      store = next
      for (const id of live.keys()) render(id)
    }).catch(error => scope.logger?.warn?.('活动状态存储不可用：' + String(error)))
    opening = ready
    scope.effect(() => async () => {
      current = false
      const prior = store
      store = undefined
      opening = undefined
      for (const id of live.keys()) producer.clear(id)
      await ready
      await prior?.close()
    })
  })

  const service: RuleActivities = {
    read(sessionId, reader, source, selected) {
      const allowed = modulesOf(sessionId)
      if (!allowed.includes(reader) || source !== '*' && !allowed.includes(source)) return
      return activities.facts(sessionId, reader, source === '*' ? allowed : [source], selected)
    },
    register(agent, definition) {
      const spec = { ...definition, agent }
      const sessionId = agent.session.id
      let declarations = live.get(sessionId)
      if (!declarations) live.set(sessionId, declarations = new Set())
      declarations.add(spec)
      const key = address(join(moduleRoot, spec.moduleId), spec.scope === 'session' ? sessionId : undefined)
      const current = () => declarations.has(spec) && modulesOf(sessionId).includes(spec.moduleId)
      if (!spec.clear && !scheduled.has(sessionId)) {
        scheduled.add(sessionId)
        queueMicrotask(() => {
          scheduled.delete(sessionId)
          if (live.has(sessionId)) render(sessionId)
        })
      }
      return {
        async run(signal) {
          if (!store) await opening
          if (!store) throw new Error('活动状态存储不可用')
          const changed = await store.apply(key, spec, () => !signal.aborted && current())
          if (!changed) return
          if (spec.scope === 'session') render(sessionId)
          else refresh(row => row.moduleId === spec.moduleId && row.scope === 'global')
        },
        dispose() {
          declarations.delete(spec)
          if (!declarations.size) { live.delete(sessionId); producer.clear(sessionId) }
          else if (!spec.clear) render(sessionId)
        },
      }
    },
  }
  ctx.provide(RULE_ACTIVITIES, service)
  ctx.effect(() => () => { live.clear(); producer.dispose() })
}
