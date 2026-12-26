import { isDeepStrictEqual } from 'node:util'
import { Document, isAlias, isMap, isNode, isScalar, isSeq, visit } from 'yaml'
import type { Alias, Scalar, YAMLMap } from 'yaml'
import type { RuleDefinition, RuleSettings } from '../shared/rules.ts'
import type { ModuleDefinitionSnapshot, NamedDocuments, NamedYaml } from './module-snapshot.ts'
import { withoutRuleSettings, type Projection } from './module-projection.ts'
import { record, serializeWithoutSharedAlias } from './module-write.ts'
import { RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'

const yaml = (value: unknown): string => new Document(value).toString()

function expandRuleAliases(doc: ModuleDefinitionSnapshot['doc'], value: unknown): void {
  const anchors = new Map<string, unknown>()
  const walk = (node: unknown, expected: unknown): unknown => {
    if (isAlias(node)) {
      if (anchors.has(node.source) && isDeepStrictEqual(anchors.get(node.source), expected)) return node
      const replacement = doc.createNode(expected)
      replacement.comment = node.comment
      replacement.commentBefore = node.commentBefore
      return replacement
    }
    if (isNode(node) && node.anchor) anchors.set(node.anchor, expected)
    if (isMap(node) && record(expected)) {
      for (const pair of node.items) pair.value = walk(pair.value, expected[String(pair.key)])
    } else if (isSeq(node) && Array.isArray(expected)) {
      node.items = node.items.map((item, i) => walk(item, expected[i]))
    }
    return node
  }
  doc.contents = walk(doc.contents, value) as typeof doc.contents
}

function moduleMetadata(source: Record<string, unknown>, settings: ReadonlyMap<string, RuleSettings>): Record<string, unknown> {
  const { rules, variables, variablesEnabled: _enabled, configOrder, ...metadata } = source
  if (rules !== undefined) metadata.rules = []
  if (variables !== undefined) metadata.variables = {}
  if (record(configOrder)) metadata.configOrder = Object.fromEntries(Object.entries(configOrder).filter(([id]) => !settings.has(id)))
  return metadata
}

function preserveSettingsAliasOrder(settings: ModuleDefinitionSnapshot['doc']): void {
  const firstUses = new Map<string, Alias>()
  const replacements = new Map<Scalar | Alias, Scalar | Alias>()
  visit(settings, {
    Alias(key, node) {
      if (key !== 'key' && !firstUses.has(node.source)) firstUses.set(node.source, node)
    },
    Scalar(key, node) {
      if (key === 'key' || !node.anchor) return
      const alias = firstUses.get(node.anchor)
      if (!alias) return
      const target = node.clone() as Scalar
      target.comment = alias.comment
      target.commentBefore = alias.commentBefore
      const reference = alias.clone() as Alias
      reference.comment = node.comment
      reference.commentBefore = node.commentBefore
      replacements.set(alias, target)
      replacements.set(node, reference)
    },
  })
  visit(settings, { Node: (_key, node) => isScalar(node) || isAlias(node) ? replacements.get(node) : undefined })
}

export function namedModuleFiles(snapshot: ModuleDefinitionSnapshot, { contents, settings, variables, variablesEnabled }: Projection): Record<string, string> {
  const source = snapshot.doc.clone()
  renameConflictingAnchors(source, new Map())
  const rules = source.get('rules', true)
  const originals = new Map(isSeq(rules) ? rules.items.flatMap(rule => isMap(rule) ? [[rule.get('id'), rule] as const] : []) : [])
  const values = new Map((snapshot.source.rules as RuleDefinition[] | undefined)?.map(rule => [rule.id, rule]))
  const ordered = new Map(contents.map(body => [body.id, settings[body.id]!]))
  const metadata = source.clone()
  const metadataValues = moduleMetadata(snapshot.source, ordered)
  reconcileYaml(metadata, metadata.contents, snapshot.source, metadataValues)
  const template = source.clone()
  template.comment = template.commentBefore = template.contents = null
  const state = template.clone()
  state.comment = source.comment
  state.commentBefore = source.commentBefore
  const entries = state.createNode({}) as YAMLMap
  const sourceOrder = source.get('configOrder', true)
  const orderNodes = new Map(isMap(sourceOrder) ? sourceOrder.items.map(pair => [String(pair.key), pair]) : [])
  for (const [id, value] of ordered) {
    const node = state.createNode(value) as YAMLMap
    const original = originals.get(id)
    if (original) node.items = node.items.map(pair => {
      const key = String(pair.key)
      if (key !== 'order') return original.items.find(field => String(field.key) === key)?.clone() ?? pair
      const order = orderNodes.get(id)
      if (order && isNode(order.value)) {
        pair.value = order.value.clone()
        if (isNode(pair.key) && isNode(order.key)) mergeRuleComments(pair.key, order.key)
      }
      return pair
    })
    entries.items.push(state.createPair(id, node))
  }
  const stateMap = state.createNode({}) as YAMLMap
  state.contents = stateMap as typeof state.contents
  state.set('rules', entries)
  const variableSwitch = (source.contents as YAMLMap).items.find(pair => String(pair.key) === 'variablesEnabled')
  if (variableSwitch) stateMap.items.push(variableSwitch.clone())
  state.set('module', metadata.contents)
  preserveSettingsAliasOrder(state)
  expandRuleAliases(state, { rules: Object.fromEntries(ordered), module: metadataValues, variablesEnabled })
  const variablesFile = template.clone()
  const variableNode = source.get('variables', true)
  variablesFile.contents = isNode(variableNode) ? variableNode.clone() as typeof variablesFile.contents
    : variablesFile.createNode(variables) as typeof variablesFile.contents
  const variablesKey = (source.contents as YAMLMap).items.find(pair => String(pair.key) === 'variables')?.key
  if (isNode(variablesKey)) mergeRuleComments(variablesFile, variablesKey)
  expandRuleAliases(variablesFile, variables)
  return Object.fromEntries([
    ...contents.map(content => {
      const original = originals.get(content.id)
      if (!original) return [content.id + '.yml', yaml(content)]
      const doc = template.clone()
      doc.contents = original.clone() as typeof doc.contents
      reconcileYaml(doc, doc.contents, values.get(content.id), content)
      expandRuleAliases(doc, content)
      return [content.id + '.yml', doc.toString()]
    }),
    [RULES_SETTINGS_FILE, state.toString()],
    [RULES_VARIABLES_FILE, variablesFile.toString()],
  ])
}

function mergeRuleComments(target: { comment?: string | null; commentBefore?: string | null }, source: typeof target): void {
  for (const key of ['commentBefore', 'comment'] as const) {
    if (source[key] && !target[key]?.includes(source[key])) {
      target[key] = target[key] ? target[key] + '\n' + source[key] : source[key]
    }
  }
}

function renameConflictingAnchors(node: Parameters<typeof visit>[0], nextSuffix: Map<string, number>): void {
  const renamed = new Map<string, string>()
  visit(node, (_key, item) => {
    if (isAlias(item)) item.source = renamed.get(item.source) ?? item.source
    else if (isNode(item) && item.anchor) {
      const original = item.anchor
      let name = original
      let suffix = nextSuffix.get(original)
      if (suffix !== undefined) {
        do { name = original + suffix++ } while (nextSuffix.has(name))
        nextSuffix.set(original, suffix)
      }
      renamed.set(original, name)
      nextSuffix.set(name, 2)
      item.anchor = name
    }
  })
}

export function reconstructModuleDocument({ settings }: NamedDocuments, source: Record<string, unknown>) {
  const doc = settings.doc.clone()
  doc.contents = doc.get('module', true) as typeof doc.contents
  expandRuleAliases(doc, settings.module)
  reconcileYaml(doc, doc.contents, settings.module, source)
  return { doc, text: doc.toString() }
}

export function mergeModuleDocuments(snapshot: ModuleDefinitionSnapshot, files: NamedDocuments): string {
  const base = snapshot.doc
  const rules = base.get('rules', true)
  const anchors = new Map<string, number>()
  const settingsDoc = files.settings.doc.clone()
  renameConflictingAnchors(settingsDoc, anchors)
  const metadata = settingsDoc.get('module', true) as YAMLMap
  for (const { key, value } of metadata.items) {
    const field = String(key)
    if (field !== 'rules' && field !== 'variables' && field !== 'configOrder') base.set(field, value)
  }
  if (Object.hasOwn(snapshot.source, 'variables')) {
    const original = files.variables.doc
    const node = (original.contents as YAMLMap).clone() as YAMLMap
    mergeRuleComments(node, original)
    renameConflictingAnchors(node, anchors)
    base.set('variables', node)
  }
  if (isSeq(rules)) {
    const settings = settingsDoc.get('rules', true) as YAMLMap
    const order = base.get('configOrder', true)
    const states = new Map(settings.items.map(({ key, value }) => [String(key), value]))
    const positions = new Map(isMap(order) ? order.items.map(({ key, value }) => [String(key), value]) : [])
    rules.items = (snapshot.source.rules as RuleDefinition[]).map(rule => {
      const { doc: original, value: body } = files.bodies.get(rule.id)!
      const node = (original.contents as YAMLMap).clone() as YAMLMap
      renameConflictingAnchors(node, anchors)
      const state = states.get(rule.id)
      reconcileYaml(base, node, body, rule)
      mergeRuleComments(node, original)
      if (isNode(state)) mergeRuleComments(node, state)
      if (isMap(state)) {
        for (const { key, value } of state.items) {
          if (!isScalar(key) || !isNode(value) || !Object.hasOwn(files.settings.rules.get(rule.id)!, String(key.value))) continue
          const target = key.value === 'order' ? positions.get(rule.id) : node.get(key.value, true)
          if (key.value === 'order' || isNode(target)) {
            let receiver = isNode(target) ? target : node
            if (key.value === 'order' && isMap(order) && isNode(target)) {
              receiver = value
              order.set(rule.id, receiver)
            } else if (key.value !== 'order') {
              receiver = value
              node.set(key.value, receiver)
            }
            mergeRuleComments(receiver, key)
            mergeRuleComments(receiver, value)
          }
        }
      }
      return node
    })
  }
  const enabled = settingsDoc.get('variablesEnabled', true)
  if (isNode(enabled) && base.has('variablesEnabled')) {
    const key = (settingsDoc.contents as YAMLMap).items.find(pair => String(pair.key) === 'variablesEnabled')?.key
    if (isNode(key)) mergeRuleComments(enabled, key)
    base.set('variablesEnabled', enabled)
  }
  preserveSettingsAliasOrder(base)
  expandRuleAliases(base, snapshot.source)
  return serializeWithoutSharedAlias(base, snapshot.source, '导出会改变 YAML 共享引用')
}

function capabilityIndices(before: unknown[], after: unknown[]) {
  const available = new Set(before.keys())
  const indices = new Map<number, number>()
  for (const fields of [['use', 'audience', 'tools'], ['use', 'audience'], ['use']]) {
    for (const [index, next] of after.entries()) {
      if (indices.has(index) || !record(next)) continue
      for (const previous of available) {
        const entry = before[previous]
        if (!record(entry) || !fields.every(key => isDeepStrictEqual(entry[key], next[key]))) continue
        indices.set(index, previous)
        available.delete(previous)
        break
      }
    }
  }
  return indices
}

function reconcileYaml(doc: ModuleDefinitionSnapshot['doc'], node: unknown, before: unknown, after: unknown): unknown {
  if (isDeepStrictEqual(before, after)) return node
  if (isMap(node) && record(before) && record(after)) {
    const remaining = new Set(Object.keys(after))
    node.items = node.items.filter(pair => {
      const key = isScalar(pair.key) ? String(pair.key.value ?? '') : pair.key
      if (typeof key !== 'string') return true
      if (!remaining.delete(key)) return !Object.hasOwn(before, key)
      pair.value = reconcileYaml(doc, pair.value, before[key], after[key])
      return true
    })
    for (const key of remaining) node.items.push(doc.createPair(key, after[key]))
    return node
  }
  if (isSeq(node) && Array.isArray(before) && Array.isArray(after)) {
    if (node === doc.getIn(['module', 'capabilities'], true)) {
      const indices = capabilityIndices(before, after)
      node.items = after.map((entry, index) => {
        const at = indices.get(index)
        return at === undefined ? doc.createNode(entry) : reconcileYaml(doc, node.items[at], before[at], entry)
      })
      return node
    }
    const byId = new Map(before.flatMap((v, i) => record(v) && typeof v.id === 'string' ? [[v.id, i] as const] : []))
    const items = node.items
    node.items = after.map((v,i) => {
      const at = record(v) && typeof v.id === 'string' ? byId.get(v.id) : i
      return reconcileYaml(doc, at === undefined ? undefined : items[at], at === undefined ? undefined : before[at], v)
    })
    return node
  }
  const replacement = doc.createNode(after)
  if (isNode(node)) {
    replacement.comment = node.comment
    replacement.commentBefore = node.commentBefore
    if (isScalar(node) && isScalar(replacement)) {
      replacement.type = node.type
      replacement.anchor = node.anchor
    }
  }
  return replacement
}

export function reconcileNamedRuleDocument(original: NamedYaml, value: unknown) {
  const doc = original.doc.clone()
  reconcileYaml(doc, doc.contents, original.value, value)
  return { doc, value, text: serializeWithoutSharedAlias(doc, value, '保存会改变 YAML 共享引用') }
}

export function planNamedUpdates(documents: NamedDocuments, source: Record<string, unknown>, projected: Projection,
  renamed: ReadonlyMap<string, string>) {
  const states = projected.settings
  const ids = projected.contents.map(body => body.id)
  const currentIds = [...documents.settings.rules.keys()]
  const oldState = documents.settings.value as { rules: Record<string, Record<string, unknown>> }
  const metadata = moduleMetadata(source, new Map(Object.entries(states)))
  const stateValue = { ...oldState, rules: Object.fromEntries(ids.map(id => {
    const { order: _order, ...previous } = oldState.rules[renamed.get(id) ?? id] ?? {}
    return [id, { ...withoutRuleSettings(previous), ...states[id] }]
  })), module: metadata } as Record<string, unknown>
  if (Object.hasOwn(source, 'variablesEnabled')) stateValue.variablesEnabled = projected.variablesEnabled
  else delete stateValue.variablesEnabled
  const updates = new Map<string, string>()
  for (const body of projected.contents) {
    const original = documents.bodies.get(renamed.get(body.id) ?? body.id)
    if (!original || !isDeepStrictEqual(original.content, body)) {
      updates.set(body.id + '.yml', original ? reconcileNamedRuleDocument(original, body).text : yaml(body))
    }
  }
  if (!isDeepStrictEqual(documents.variables.value, projected.variables)) {
    updates.set(RULES_VARIABLES_FILE, reconcileNamedRuleDocument(documents.variables, projected.variables).text)
  }
  if (!isDeepStrictEqual(ids, currentIds) || !isDeepStrictEqual(documents.settings.value, stateValue)) {
    const doc = documents.settings.doc.clone()
    reconcileYaml(doc, doc.contents, documents.settings.value, stateValue)
    const rules = doc.get('rules', true) as YAMLMap
    const byId = new Map(rules.items.map(item => [String(item.key), item]))
    rules.items = ids.map(id => byId.get(id)!)
    updates.set(RULES_SETTINGS_FILE, serializeWithoutSharedAlias(doc, stateValue, '保存会改变 YAML 共享引用'))
  }

  const names = new Set(ids)
  const removed = currentIds.filter(id => !names.has(id))
  return { ids, currentIds, removed, updates }
}
