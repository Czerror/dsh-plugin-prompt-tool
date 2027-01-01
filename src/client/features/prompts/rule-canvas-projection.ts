import type { RuleExecutionPoint } from '../../../engine/compile/execution-point.ts'
import type { RuleAction, RuleCondition, RuleDefinition, RuleEditorMeta } from '../../../shared/rules.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { deepEqual } from '../../data/dirty-state.ts'
import type { RuleCanvasBrowse } from '../../data/rule-canvas-browse.ts'
import { ruleExecutionPoint } from '../../data/rule-execution-point.ts'
import { actionSummary, conditionSummary, isActionNode, isBranchNode, nodeList, valueAt, valueText, type RuleNode } from './rule-steps.ts'
import type { RuleCanvasEdge, RuleCanvasNode } from './RuleCanvas.tsx'
import { triggerLabel } from './rule-labels.ts'

type RuleCanvasDescriptor =
  | { kind: 'condition'; path: string; value: RuleCondition }
  | { kind: 'action'; path: string; actionId: string; value: RuleAction }
  | { kind: 'branch'; path: string; value: Record<string, unknown> }
  | { kind: 'unknown'; path: string; value: unknown }
  | { kind: 'group'; path: string; value?: RuleCondition }

export interface RuleCanvasTarget { id: string; label: string; kind: 'condition' | 'then' | 'else'; path: string; executionPoint?: string }
interface RuleCanvasProjection {
  nodes: RuleCanvasNode[]
  edges: RuleCanvasEdge[]
  descriptors: Map<string, RuleCanvasDescriptor>
  idByPath: Map<string, string>
  targets: RuleCanvasTarget[]
  nodeById: Map<string, RuleCanvasNode>
  targetById: Map<string, RuleCanvasTarget>
  top: number
}

export interface LibraryTarget extends RuleCanvasTarget {
  nodeId: string
  owner: object
  slot: string
  duplicate: boolean
}

function scopeTitle(t: PromptToolTranslate, condition: RuleCondition | undefined): string | undefined {
  const scope = condition?.scope
  if (condition && Object.keys(condition).length === 1 && scope && typeof scope === 'object' && 'audience' in scope && Object.keys(scope).length === 1) {
    if (scope.audience === 'main') return t('page.features.label')
    if (scope.audience === 'subagent') return t('page.subagent.label')
  }
}

function branchTitle(t: PromptToolTranslate, condition: RuleCondition | undefined): string {
  return scopeTitle(t, condition) ?? conditionSummary(t, condition)
}

export function libraryTargetOptions(graph: RuleCanvasProjection, rule: RuleDefinition, t: PromptToolTranslate): LibraryTarget[] {
  const descriptorAt = (path: string) => graph.descriptors.get(graph.idByPath.get(path)!)
  const counts = new Map<string, number>()
  const targets: LibraryTarget[] = []
  for (const target of graph.targets) {
    if (target.executionPoint) continue
    const parts = target.path.split(':')
    const trail: string[] = []
    let owner: object = rule, parent = 'if', offset = 0
    while (parts[offset] !== 'if' && offset + 1 < parts.length) {
      if (parts[offset] === 'else') trail.push(t('canvas.elseBranch'))
      offset += 2
      parent = parts.slice(0, offset).join(':')
      const branch = descriptorAt(parent)
      if (branch?.kind !== 'branch') break
      owner = branch.value
      trail.push(branchTitle(t, branch.value.if as RuleCondition | undefined))
    }
    if (owner === rule) trail.push(t('canvas.ruleEntry'))
    if (target.kind !== 'condition') trail.push(target.label)
    else for (let i = offset + 2; i < parts.length; i += 2) {
      const child = descriptorAt(parts.slice(0, i + 1).join(':'))
      if (child?.kind === 'condition' || child?.kind === 'group') trail.push(branchTitle(t, child.value))
    }
    const label = trail.join(' / ')
    counts.set(label, (counts.get(label) ?? 0) + 1)
    const nodeId = graph.idByPath.get(target.path) ?? graph.idByPath.get(parent)!
    targets.push({ ...target, label, nodeId, owner, slot: parts.slice(offset).join(':'), duplicate: false })
  }
  const seen = new Map<string, number>()
  for (const target of targets) {
    if (counts.get(target.label) === 1) continue
    const index = (seen.get(target.label) ?? 0) + 1
    seen.set(target.label, index)
    target.label += ` · ${index}`
    target.duplicate = true
  }
  return targets
}

export function resolveLibraryTarget(targets: readonly LibraryTarget[], selected: LibraryTarget): LibraryTarget | undefined {
  const same = targets.find(target => target.slot === selected.slot && target.owner === selected.owner)
  if (same || selected.duplicate) return same
  const matching = targets.filter(target => target.slot === selected.slot && target.label === selected.label && deepEqual(target.owner, selected.owner))
  return matching.length === 1 ? matching[0] : undefined
}

function canvasIdentities(rule: RuleDefinition, state: RuleCanvasBrowse['identity']) {
  const present = new WeakSet<object>()
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || present.has(value)) return
    present.add(value)
    for (const child of Object.values(value)) visit(child)
  }
  visit(rule)
  const paths = new Map<string, { value: unknown; id: string }>()
  const get = (path: string) => {
    const value = valueAt(rule, path), previous = state.paths.get(path)
    let id = value !== null && typeof value === 'object' ? state.objects.get(value) : undefined
    if (!id && previous && (previous.value === value || previous.value === null || typeof previous.value !== 'object' || !present.has(previous.value))) id = previous.id
    id ??= `node-${++state.next}`
    if (value !== null && typeof value === 'object') state.objects.set(value, id)
    paths.set(path, { value, id })
    return id
  }
  return { get, paths }
}

export function executionPointKey(point: RuleExecutionPoint, action: RuleAction): string {
  return `${point.channel}\u0000${point.phase}\u0000${point.lifecycle}\u0000${action.waterfallPosition ?? 'default'}`
}

export function projectRuleCanvas(input: {
  rule: RuleDefinition
  meta: RuleEditorMeta
  t: PromptToolTranslate
  identity: RuleCanvasBrowse['identity']
}): RuleCanvasProjection {
  const { rule, t, meta } = input
  const identity = canvasIdentities(rule, input.identity)
  const conditionLabelWidth = Math.max(...[
    t('configs.view.all'), t('canvas.any'), t('canvas.none'), t('canvas.negate'),
  ].map(label => [...label].reduce((width, char) => width + (char.charCodeAt(0) > 127 ? 11 : 7), 16)))
  const conditionDepthGap = Math.max(280, 216 + 2 * (conditionLabelWidth + 16))
  const nodes: RuleCanvasNode[] = []
  const edges: RuleCanvasEdge[] = []
  const descriptors = new Map<string, RuleCanvasDescriptor>()
  const targets: RuleCanvasTarget[] = []
  const groupId = (path: string) => `group:${identity.get(path)}`
  const addNode = (node: RuleCanvasNode, descriptor: RuleCanvasDescriptor) => {
    nodes.push({ ...node, noticeIdentity: descriptor.kind === 'action' ? descriptor.actionId : descriptor.path })
    descriptors.set(node.id, descriptor)
  }
  const entryY = 48
  let y = entryY
  const addCondition = (condition: RuleCondition | undefined, path: string, parent?: string, parentKind?: string, depth = 0): string => {
    const keys = Object.keys(condition ?? {})
    const kind = keys.length === 1 ? keys[0]! : undefined
    const value = kind === undefined || condition === undefined ? undefined : (condition as Record<string, unknown>)[kind]
    const validComposite = kind === 'not' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : kind === 'all' || kind === 'any' || kind === 'notAny' ? Array.isArray(value) && value.every(child => child !== null && typeof child === 'object' && !Array.isArray(child)) : false
    const composite = validComposite
    const invalidComposite = (kind === 'not' || kind === 'all' || kind === 'any' || kind === 'notAny') && !validComposite
    const id = composite ? groupId(path) : invalidComposite ? `unknown-condition:${identity.get(path)}` : `condition:${identity.get(path)}`
    const x = 40 - depth * conditionDepthGap
    addNode({ id, ...(path === 'if' ? { ruleEntry: true } : {}),
      title: composite ? (kind === 'all' ? 'AND' : kind === 'any' ? 'OR' : kind === 'notAny' ? 'NOT ANY' : 'NOT') : condition === undefined ? t('triggers.unconditional') : kind ? triggerLabel(t, kind) : t('rules.steps.unknown'),
      value: composite || condition === undefined ? undefined : invalidComposite ? t('canvas.rawPreserved')
        : kind ? scopeTitle(t, condition) ?? valueText(t, kind, value) : conditionSummary(t, condition),
      x, y, width: 216, height: 112, kind: composite ? 'group' : 'condition' },
    composite ? { kind: 'group', path, value: condition } : invalidComposite ? { kind: 'unknown', path, value: condition } : { kind: 'condition', path, value: condition ?? {} })
    if (parent) edges.push({ from: id, to: parent, label: t(parentKind === 'not' ? 'canvas.negate' : parentKind === 'any' ? 'canvas.any' : parentKind === 'notAny' ? 'canvas.none' : 'configs.view.all'), kind: 'condition' })
    if (!invalidComposite) targets.push({ id: `${id}:target`, label: t(composite ? 'canvas.conditionGroup' : 'canvas.condition'), kind: 'condition', path })
    y += 136
    if (composite && value !== undefined) {
      const children = kind === 'not' ? [value] : value as unknown[]
      children.forEach((child, index) => addCondition(child as RuleCondition, `${path}:${kind}:${index}`, id, kind, depth + 1))
    }
    return id
  }
  const rootCondition = addCondition(rule.if, 'if')
  const addActions = (items: readonly RuleNode[], path: string, branchId: string, branchKind: 'then' | 'else', startY: number): number => {
    const branchLabel = t(branchKind === 'then' ? 'canvas.match' : 'rules.steps.elseLabel')
    const byPoint = new Map<string, { point: RuleExecutionPoint | undefined; sequence: Array<{ id: string; index: number }> }>()
    const unknowns: string[] = []
    const branches: Array<{ node: Record<string, unknown>; path: string; id: string; conditionId: string }> = []
    for (const [index, item] of items.entries()) {
      const nodePath = `${path}:${index}`
      if (isActionNode(item)) {
        const point = ruleExecutionPoint(item, rule, meta)
        const execution = point === undefined ? `unknown:${nodePath}`
          : executionPointKey(point, item)
        const id = `action:${item.id}`
        const lane = byPoint.get(execution) ?? { point, sequence: [] }
        lane.sequence.push({ id, index }); byPoint.set(execution, lane)
        if (point !== undefined) targets.push({ id: `${id}:target`, label: `${branchLabel} · ${point.channel} · ${point.phase}`, kind: branchKind, path, executionPoint: execution })
      } else if (isBranchNode(item)) {
        const branch = item as Record<string, unknown>
        const id = `branch:${identity.get(nodePath)}`
        const conditionId = addCondition(branch.if as RuleCondition | undefined, `${nodePath}:if`)
        branches.push({ node: branch, path: nodePath, id, conditionId })
      } else {
        const id = `unknown:${identity.get(nodePath)}`
        unknowns.push(id)
        descriptors.set(id, { kind: 'unknown', path: nodePath, value: item })
      }
    }
    let column = 0
    const nextColumnX = () => 680 + column++ * 280
    let bottom = startY + 136
    for (const [execution, { point, sequence }] of byPoint) {
      const x = nextColumnX()
      const laneId = `lane:${identity.get(`${path}:${execution}`)}`
      const display = rule.executionScope === 'process' ? t('canvas.processPublication')
        : point?.channel === 'tools/result' || point?.channel === 'ptc-runtime/state-lost' ? `${triggerLabel(t, point.channel)} · ${t('canvas.notification')}` : undefined
      const position = items[sequence[0]!.index]?.waterfallPosition
      const title = !point ? t('canvas.unknownExecutionPoint')
        : display ?? `${triggerLabel(t, point.channel)} · ${triggerLabel(t, point.lifecycle === 'registration' ? point.lifecycle : point.phase)}`
      const laneLabel = position === 'outermost' ? `${title} · ${triggerLabel(t, position)}` : title
      const detail = point && `${branchKind.toUpperCase()} · ${display ?? execution.replaceAll('\u0000', ' · ')}`
      bottom = Math.max(bottom, startY + sequence.length * 136 + 56)
      addNode({ id: laneId, title: laneLabel, value: detail, x: x - 16, y: startY - 56, width: 248, height: 48 + sequence.length * 136, kind: 'group', region: true, members: sequence.map(entry => entry.id) },
        { kind: 'group', path })
      if (point) targets.push({ id: `${laneId}:target`, label: `${branchLabel} · ${laneLabel}`, kind: branchKind, path, executionPoint: execution })
      sequence.forEach((entry, order) => {
        const item = items[entry.index] as RuleAction
        const nodePath = `${path}:${entry.index}`
        const id = entry.id
        addNode({ id, title: triggerLabel(t, item.kind, 'action'), value: actionSummary(t, item),
          x, y: startY + order * 136, width: 216, height: 112, kind: 'action' },
        { kind: 'action', path: nodePath, actionId: item.id, value: item })
        edges.push({ from: order === 0 ? branchId : sequence[order - 1]!.id, to: id, label: order === 0 ? undefined : t('canvas.order'), kind: order === 0 ? branchKind : 'order' })
      })
    }
    for (const id of unknowns) {
      const x = nextColumnX()
      addNode({ id, title: t('rules.steps.unknown'), value: t('canvas.rawPreserved'), x, y: startY, width: 216, height: 112, kind: 'action' }, descriptors.get(id)!)
      edges.push({ from: branchId, to: id, label: t('canvas.unknownStructure'), kind: branchKind })
    }
    for (const branch of branches) {
      const branchY = bottom
      addNode({ id: branch.id, title: branchTitle(t, branch.node.if as RuleCondition | undefined), value: t('canvas.conditionalBranch'), x: 360, y: branchY, width: 216, height: 112, kind: 'condition' },
        { kind: 'branch', path: branch.path, value: branch.node })
      edges.push({ from: branchId, to: branch.conditionId, label: branchLabel, kind: branchKind }, { from: branch.conditionId, to: branch.id, label: t('rules.steps.branchLabel'), kind: 'then' })
      const branchThenPath = `${branch.path}:then`, branchElsePath = `${branch.path}:else`
      const branchThenId = `scope:${branchThenPath}:${identity.get(branchThenPath)}`
      const branchThenY = branchY + 136
      addNode({ id: branchThenId, title: t('canvas.thenTitle'), x: 360, y: branchThenY, width: 216, height: 112, kind: 'group' }, { kind: 'group', path: branchThenPath, value: branch.node.if as RuleCondition | undefined })
      targets.push({ id: `${branchThenId}:target`, label: t('canvas.thenBranch'), kind: 'then', path: branchThenPath })
      edges.push({ from: branch.id, to: branchThenId, label: t('canvas.match'), kind: 'then' })
      const childThen = addActions(nodeList(branch.node.then), branchThenPath, branchThenId, 'then', branchThenY)
      let childElse = childThen
      if (Array.isArray(branch.node.else)) {
        const branchElseId = `scope:${branchElsePath}:${identity.get(branchElsePath)}`
        const branchElseY = childThen + 24
        addNode({ id: branchElseId, title: t('canvas.elseTitle'), x: 360, y: branchElseY, width: 216, height: 112, kind: 'group' }, { kind: 'group', path: branchElsePath, value: branch.node.if as RuleCondition | undefined })
        targets.push({ id: `${branchElseId}:target`, label: t('canvas.elseBranch'), kind: 'else', path: branchElsePath })
        edges.push({ from: branch.id, to: branchElseId, label: t('rules.steps.elseLabel'), kind: 'else' })
        childElse = addActions(nodeList(branch.node.else), branchElsePath, branchElseId, 'else', branchElseY)
      } else targets.push({ id: `${branchElsePath}:target`, label: t('rules.steps.addElse'), kind: 'else', path: branchElsePath })
      bottom = Math.max(childThen, childElse) + 32
    }
    return bottom
  }
  const thenRoot = `scope:then:${identity.get('then')}`
  addNode({ id: thenRoot, title: t('canvas.thenTitle'), x: 360, y: entryY, width: 216, height: 112, kind: 'group' }, { kind: 'group', path: 'then', value: rule.if })
  edges.push({ from: rootCondition, to: thenRoot, label: t('canvas.match'), kind: 'then' })
  targets.push({ id: `${thenRoot}:target`, label: t('canvas.thenBranch'), kind: 'then', path: 'then' })
  const thenBottom = addActions(nodeList(rule.then), 'then', thenRoot, 'then', entryY)
  if (rule.else !== undefined) {
    const elseRoot = `scope:else:${identity.get('else')}`
    const elseY = thenBottom + 32
    addNode({ id: elseRoot, title: t('canvas.elseTitle'), x: 360, y: elseY, width: 216, height: 112, kind: 'group' }, { kind: 'group', path: 'else', value: rule.if })
    edges.push({ from: rootCondition, to: elseRoot, label: t('rules.steps.elseLabel'), kind: 'else' })
    targets.push({ id: `${elseRoot}:target`, label: t('canvas.elseBranch'), kind: 'else', path: 'else' })
    addActions(nodeList(rule.else), 'else', elseRoot, 'else', elseY)
  } else {
    targets.push({ id: 'else:target', label: t('rules.steps.addElse'), kind: 'else', path: 'else' })
  }
  const offset = 40 - nodes.reduce((left, node) => Math.min(left, node.x), 40)
  const targetById = new Map(targets.map(target => [target.id, target]))
  const nodeById = new Map<string, RuleCanvasNode>()
  let top = 0
  for (const node of nodes) {
    node.x += offset
    node.dropTarget = targetById.get(`${node.id}:target`)?.id
    nodeById.set(node.id, node)
    top = Math.min(top, node.y)
  }
  const idByPath = new Map<string, string>()
  for (const [id, descriptor] of descriptors) if (!id.startsWith('lane:')) idByPath.set(descriptor.path, id)
  input.identity.paths = identity.paths
  return { nodes, edges, descriptors, targets, idByPath, nodeById, targetById, top }
}
