export interface ConditionInput {
  channel?: string
  signal?: AbortSignal
  source?: { kind?: string; plugin?: string }
  name?: string
  args?: readonly { messages?: unknown; message?: unknown }[]
  [field: string]: unknown
}
export interface ObservedSession {
  id?: string
  header?: { delegationDepth?: number }
  surface?: { replaceGeneration?: number }
  snapshotEvents?(): readonly ObservedEvent[]
}
export interface ObservedEvent { seq?: number; type?: string; data?: { turn?: number } }
export interface Reminder {
  moduleId: string
  count: number
  epoch: number
  pendingVersion: string
  due: boolean
  predicate: Predicate
}
export type Fields = Record<string, unknown>
type Node = { predicate: string; options: Fields } | { operator: string; children: Node[] }
type Observer = (session: ObservedSession, event: ObservedEvent) => void
type Result = boolean | symbol
export interface Predicate {
  (input: ConditionInput): Result
  kind: string
  memoryReminders?: Reminder[]
  observe?: Observer
}
interface Definition {
  fields: readonly string[]
  dependencies?: readonly string[]
}
export interface ConditionPlan {
  when?: Node
  actions: Record<string, Node>
  dependencies: string[]
  shared: Node[]
}

export function conditionTree(
  input: { when?: unknown; actions: Fields },
  definitions: Record<string, Definition>,
  operators: readonly string[],
  validate?: (kind: string, fields: Fields, action: boolean) => void,
): ConditionPlan {
  const indexed = new Map<object, Node>()
  const shared = new Set<Node>()
  const dependencies = new Set<string>()
  const visiting = new Set<object>()

  function parse(value: unknown, action: boolean): Node {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('rule.if: when must be an object (a composite node or a predicate node)')
    const known = indexed.get(value)
    if (known) {
      shared.add(known)
      return known
    }
    if (visiting.has(value)) throw new TypeError('rule.if: cyclic condition')
    visiting.add(value)
    const keys = Object.keys(value)
    if (keys.length === 0) throw new TypeError('rule.if: when must not be an empty object')
    if (keys.length !== 1) throw new TypeError(`rule.if: when must declare exactly one key — got ${keys.join(', ')}`)
    const key = keys[0]!
    const kind = key === 'soul' ? 'memory' : key
    const fields = (value as Fields)[key]
    let node: Node
    if (operators.includes(kind)) {
      const children = kind === 'not' ? [fields] : fields
      if (!Array.isArray(children) || !children.length) throw new TypeError(`rule.if: when.${kind} must be a non-empty array of nodes`)
      node = { operator: kind, children: children.map(child => parse(child, action)) }
    } else {
      if (!Object.hasOwn(definitions, kind)) throw new TypeError(`rule.if: unknown predicate ${JSON.stringify(kind)} — known predicates: ${Object.keys(definitions).join(', ')}`)
      if (fields != null && (typeof fields !== 'object' || Array.isArray(fields))) throw new TypeError(`rule.if: when.${kind} must be an object`)
      const options = (fields ?? {}) as Fields
      const definition = definitions[kind]!
      for (const field of Object.keys(options)) {
        if (!definition.fields.includes(field)) throw new TypeError(`rule.if: unknown field ${kind}.${field}`)
      }
      validate?.(kind, options, action)
      for (const dependency of definition.dependencies ?? []) dependencies.add(dependency)
      node = { predicate: kind, options }
    }
    visiting.delete(value)
    indexed.set(value, node)
    return node
  }

  const when = input.when == null ? undefined : parse(input.when, false)
  const actions = Object.fromEntries(Object.entries(input.actions).map(([id, tree]) => [id, parse(tree, true)]))
  return { when, actions, dependencies: [...dependencies], shared: [...shared] }
}

function cached(predicate: Predicate): Predicate {
  const results = new WeakMap<object, { result: Result; reminders?: Reminder[] } | { error: unknown }>()
  const read: Predicate = (input: ConditionInput) => {
    if (!input || typeof input !== 'object') return predicate(input)
    let entry = results.get(input)
    if (!entry) {
      try { entry = { result: predicate(input), reminders: predicate.memoryReminders } }
      catch (error) { entry = { error } }
      results.set(input, entry)
    }
    if ('error' in entry) throw entry.error
    read.memoryReminders = entry.reminders
    return entry.result
  }
  read.kind = predicate.kind
  return read
}

export function bindConditionTree(
  plan: ConditionPlan,
  create: (kind: string, options: Fields) => Predicate,
  combine: (node: Record<string, Predicate | Predicate[]>) => Predicate,
) {
  if (!Object.keys(plan.actions).length && (!plan.when || 'predicate' in plan.when)) {
    return { when: plan.when && create(plan.when.predicate, plan.when.options), actions: {} }
  }
  const shared = new Set(plan.shared)
  const bound = new Map<Node, Predicate>()
  function bind(node: Node, observers: Observer[]): Predicate {
    const known = bound.get(node)
    if (known) return known
    let predicate: Predicate
    if ('predicate' in node) {
      predicate = create(node.predicate, node.options)
      if (predicate.observe) observers.push(predicate.observe)
    } else {
      const children = node.children.map(child => bind(child, observers))
      predicate = combine({ [node.operator]: node.operator === 'not' ? children[0]! : children })
    }
    if (!shared.has(node)) return predicate
    const memo = cached(predicate)
    bound.set(node, memo)
    return memo
  }

  function root(node: Node) {
    const observers: Observer[] = []
    const predicate = bind(node, observers)
    if (!observers.length) return predicate
    const result: Predicate = (input: ConditionInput) => {
      const hit = predicate(input)
      result.memoryReminders = predicate.memoryReminders
      return hit
    }
    result.kind = predicate.kind
    result.observe = (session, event) => {
      for (const observe of observers) observe(session, event)
    }
    return result
  }

  return {
    when: plan.when && root(plan.when),
    actions: Object.fromEntries(Object.entries(plan.actions).map(([id, node]) => [id, root(node)])),
  }
}
