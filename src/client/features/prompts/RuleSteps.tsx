import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { configIdentityKey } from '../../../shared/module-config-order.ts'
import type { RuleCanvasBrowse } from '../../data/rule-canvas-browse.ts'
import type { RuleAction, RuleCondition, RuleDefinition, RuleEditorMeta } from '../../../shared/rules.ts'
import type { RuleEntry } from '../../data/rule-drafts.ts'
import type { FieldDraft } from '../../data/workspace-drafts.ts'
import type { EngineMeta } from '../../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { CanvasChoice } from '../../ui/CanvasChoice.tsx'
import { FormField } from '../../ui/FormField.tsx'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { SearchInput } from '../../ui/SearchInput.tsx'
import { IconAddOutlineRegular, IconChevronDownOutlineRegular, IconCloseFillRegular, IconTrashOutlineRegular } from '../../ui/icons.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import ui from '../../ui/controls.module.css'
import { RemoveButton, StepAdd, type StepCreation } from './RuleStepCard.tsx'
import { DispatchFields, RuleConditionFields, RuleParameterFields, appendCondition, cleared, removeConditionDraft } from './RuleFields.tsx'
import { AssemblyFields, MessageFilterFields, VisibilityFields } from './RuleSurfaceFields.tsx'
import { ActivityActionFields } from './ActivityFields.tsx'
import { ModulePersonaCard } from './ModulePersonaCard.tsx'
import { TriggerJsonField, asTriggerRecord } from './RuleJsonField.tsx'
import { hostCapabilityLabel, triggerLabel } from './rule-labels.ts'
import { scopedRuleMeta } from '../../data/host-control-policy.ts'
import { DEFAULT_INJECTION_LAYER, injectionLayer } from '../../../engine/compile/execution-point.ts'
import { actionDraft, ruleExecutionPoint } from '../../data/rule-execution-point.ts'
import { instructionNodes, RuleEditorCanvas, type CanvasInstructionFile, type RuleCanvasEdge } from './RuleCanvas.tsx'
import { executionPointKey, libraryTargetOptions, projectRuleCanvas, resolveLibraryTarget, type LibraryTarget } from './rule-canvas-projection.ts'
import {
  actionDetail, actionSummary, collectActionIds, conditionSummary, definitionPath, nodeList, valueAt,
} from './rule-steps.ts'
import css from './rules.module.css'

type LibraryKind = 'condition' | 'action' | 'branch'
type LibraryItem = { kind: LibraryKind; name: string; label: string; example?: Record<string, unknown> }

function additionLabel(t: PromptToolTranslate, entry: ReturnType<typeof scopedRuleMeta>['additions'][number]): string {
  return entry.name === entry.kind ? triggerLabel(t, entry.kind, 'action') : hostCapabilityLabel(t, entry.name)
}

function RuleLibrary({ t, meta, libraryOpen, libraryId, onCloseLibrary, disabled, selected, onSelect, onBrowse, payload, setDragPayload }: {
  t: PromptToolTranslate
  meta: ReturnType<typeof scopedRuleMeta>
  libraryOpen: boolean
  libraryId: string
  onCloseLibrary: () => void
  disabled: boolean
  selected?: LibraryItem
  onSelect: (item: LibraryItem, trigger: HTMLButtonElement) => void
  onBrowse: () => void
  payload: (kind: LibraryKind, name: string) => string
  setDragPayload: (data: string) => void
}): ReactNode {
  const [query, setQuery] = useState('')
  const [selectedCategory, setCategory] = useState<'condition' | 'action'>('condition')
  const category = meta.predicates.length ? selectedCategory : 'action'
  const [searchBoth, setSearchBoth] = useState(false)
  const branchLabel = t('rules.steps.branchLabel')
  const groups = useMemo(() => (['condition', 'action'] as const).map(kind => {
    const items: LibraryItem[] = kind === 'condition'
      ? meta.predicates.map(entry => ({ kind, name: entry.kind, label: triggerLabel(t, entry.kind, kind), example: entry.example }))
      : meta.additions.map(entry => ({ kind, name: entry.name, label: additionLabel(t, entry), example: entry.example }))
    if (kind === 'action' && meta.predicates.length) items.push({ kind: 'branch', name: 'branch', label: branchLabel })
    return { kind, items: items.map(item => ({ item, search: `${item.name} ${item.label}`.toLowerCase() })) }
  }), [meta, t, branchLabel])
  if (!libraryOpen) return <section id={libraryId} className={css.canvasLibrary} data-canvas-obstacle="left" hidden />
  const filter = query.trim().toLowerCase()
  const both = filter.length > 0 && searchBoth
  const visible = groups.map(group => ({
    ...group,
    label: t(group.kind === 'condition' ? 'rules.libraryConditions' : 'rules.libraryActions'),
    items: filter ? group.items.filter(item => item.search.includes(filter)) : group.items,
  }))
  const results = visible.filter(group => (both || group.kind === category) && group.items.length)
  return <section id={libraryId} className={css.canvasLibrary} data-canvas-obstacle="left" aria-label={t('rules.nodeLibrary')}>
    <header className={css.libraryHeading}>
      <strong>{t('rules.nodeLibrary')}</strong>
      <Button icon aria-label={t('rules.hideLibrary')} onClick={event => { event.stopPropagation(); onCloseLibrary() }}><IconCloseFillRegular /></Button>
    </header>
    <SearchInput aria-label={t('rules.librarySearch')} value={query} onChange={event => {
      onBrowse()
      setQuery(event.target.value)
      setSearchBoth(true)
    }} />
    <div className={css.librarySection} role="group" aria-label={t('rules.nodeLibrary')}>
      {visible.map(({ kind, items, label }) => <button key={kind} type="button" disabled={kind === 'condition' && !meta.predicates.length} aria-pressed={both || category === kind}
        aria-controls={`${libraryId}-results`} onClick={() => {
          onBrowse()
          setSearchBoth(false)
          setCategory(kind)
        }}>
        {label}<span className={css.libraryCount}>{items.length}</span>
      </button>)}
    </div>
    <div className={css.libraryBody} id={`${libraryId}-results`} key={JSON.stringify([filter, both || category])}>
      {!results.length && <p role="status">{t('rules.libraryNoMatch')}</p>}
      {results.map(({ kind, items, label }) => {
        return <section key={kind} className={css.libraryGroup} aria-label={label}>
          {both && <h4>{label}</h4>}
          <div>
            {items.map(({ item }) => <button key={`${item.kind}:${item.name}`} type="button" className={css.libraryItem}
              data-library-kind={item.kind} draggable={!disabled} aria-pressed={selected?.kind === item.kind && selected.name === item.name}
              onDragStart={event => {
                const data = payload(item.kind, item.name)
                setDragPayload(data)
                event.dataTransfer.effectAllowed = 'copy'
                event.dataTransfer.setData('application/x-prompt-tool-rule-node', data)
              }} onDragEnd={() => setDragPayload('')} onClick={event => onSelect(item, event.currentTarget)}>
              <strong>{item.label}</strong>
            </button>)}
          </div>
        </section>
      })}
    </div>
  </section>
}

function LibraryProperties({ t, item, targets, disabled, onAdd, onPreview }: {
  t: PromptToolTranslate; item: LibraryItem; targets: readonly LibraryTarget[]; disabled: boolean; onAdd: (targetId: string) => void
  onPreview: (nodeId?: string) => void
}): ReactNode {
  const [selected, setSelected] = useState(() => targets.length === 1 ? targets[0] : undefined)
  const [focused, setFocused] = useState<LibraryTarget>()
  const target = selected && resolveLibraryTarget(targets, selected)
  const preview = focused ? resolveLibraryTarget(targets, focused) : target
  useLayoutEffect(() => { onPreview(preview?.nodeId); return () => onPreview(undefined) }, [onPreview, preview?.nodeId])
  const options = targets.map(option => ({ value: option.id, label: option.label }))
  const detail = item.kind === 'branch' ? undefined : item.kind === 'condition'
    ? conditionSummary(t, item.example as RuleCondition)
    : ['activity', 'auxiliary-dispatch'].includes(item.name) ? actionSummary(t, { ...item.example, id: '', kind: item.name })
      : actionDetail(t, item.example?.config)
  return <div className={css.inspectorFields}>
    {detail && (item.kind === 'action' || detail !== item.label) && <p className={css.libraryExample}>{detail}</p>}
    {options.length > 0 ? <AutoSaveSelection.Provider value={undefined}>
      <FormField className={css.libraryTarget} label={t('rules.libraryTarget')} error={selected && !target ? t('rules.libraryTargetChanged') : undefined}>
        <CanvasChoice t={t} ariaLabel={t('rules.libraryTarget')} value={target?.id ?? ''}
          options={options} onChange={id => setSelected(targets.find(option => option.id === id))}
          onOptionFocus={id => setFocused(targets.find(option => option.id === id))} disabled={disabled} />
      </FormField>
    </AutoSaveSelection.Provider> : <p role="status">{t('rules.libraryNoTarget')}</p>}
    <Button className={css.stepAddSubmit} icon data-action-hint="" variant="primary" disabled={disabled || target === undefined}
      aria-label={t('rules.libraryAdd')} onClick={() => { if (target) onAdd(target.id) }}><IconAddOutlineRegular /></Button>
  </div>
}

function withValue(source: unknown, path: readonly (string | number)[], value: unknown): unknown {
  if (!path.length) return value
  const [key, ...rest] = path
  if (Array.isArray(source)) {
    const next = [...source], index = Number(key)
    const child = withValue(next[index], rest, value)
    if (child === undefined) next.splice(index, 1)
    else next[index] = child
    return next
  }
  const next = { ...asTriggerRecord(source) }
  const child = withValue(next[String(key)], rest, value)
  if (child === undefined) delete next[String(key)]
  else next[String(key)] = child
  return next
}

function NodeActions(props: { t: PromptToolTranslate; id: string; index: number; total: number; disabled?: boolean; onMove: (offset: -1 | 1) => void; onRemove: () => void }): ReactNode {
  const { t } = props
  return <>
    <HintTooltip label={t('rules.moveUp', { id: props.id })}><Button className={css.ruleMove} data-direction="up" icon aria-label={t('rules.moveUp', { id: props.id })} disabled={props.disabled || props.index === 0} onClick={() => props.onMove(-1)}><IconChevronDownOutlineRegular /></Button></HintTooltip>
    <HintTooltip label={t('rules.moveDown', { id: props.id })}><Button className={css.ruleMove} data-direction="down" icon aria-label={t('rules.moveDown', { id: props.id })} disabled={props.disabled || props.index === props.total - 1} onClick={() => props.onMove(1)}><IconChevronDownOutlineRegular /></Button></HintTooltip>
    <RemoveButton label={t('rules.steps.remove', { id: props.id })} disabled={props.disabled} onClick={props.onRemove} />
  </>
}

interface StepContext {
  sessionId?: string
  rule: RuleDefinition
  t: PromptToolTranslate
  meta: RuleEditorMeta
  engineMeta: EngineMeta
  fields: Map<string, FieldDraft>
  disabled: boolean
  onDraft: () => void
  creation: StepCreation
  select: (path: string) => void
}

function ActionFields(props: {
  context: StepContext
  action: RuleAction
  fieldKey: string
  entry?: RuleEditorMeta['actions'][number]
  choices: RuleEditorMeta['actions']
  controls: RuleEditorMeta['hostControls']
  onChange: (action: RuleAction) => void
}): ReactNode {
  const { context, action, entry, fieldKey } = props
  const { t } = context
  const host = action.kind === 'host-control'
  const continuous = action.kind === 'instruction-policy' || action.kind === 'tool-visibility'
  const control = host ? context.meta.hostControls?.find(item => item.capability === action.capability) : undefined
  const layer = injectionLayer(action.config, context.rule.layer) ?? DEFAULT_INJECTION_LAYER
  const { mergeMode, position, ...injectionDefaults } = asTriggerRecord(entry?.defaults?.config)
  const policy = context.engineMeta.layerFieldPolicies[layer]
  const usesOrder = layer === 'system-section' || layer === 'runtime-context' || asTriggerRecord(action.config).strategy === 'context-activation'
  const staticAudience = ruleExecutionPoint(action, context.rule, context.meta)?.lifecycle === 'registration'
  const defaults = action.kind === 'request-params' ? { patch: { temperature: undefined, maxTokens: undefined } }
    : action.kind === 'inject-text' ? { config: { ...injectionDefaults, layer, text: '', ...(policy?.merge ? { mergeMode } : {}), ...(policy?.position ? { position } : {}), ...(staticAudience ? { audience: '' } : {}) } }
      : host ? control && { value: control.value }
        : ['tool-gate', 'tool-result', 'stream-output'].includes(action.kind) ? { ...entry?.defaults, [action.kind === 'tool-gate' ? 'reason' : 'text']: '' }
          : entry?.defaults
  return <div className={css.inspectorFields}>
    {entry === undefined
      ? <><p role="note">{t('rules.unknown')}</p><TriggerJsonField {...context} label={t('rules.rawAction')} shape="object" value={action} fieldKey={fieldKey}
        onChange={next => props.onChange(asTriggerRecord(next) as unknown as RuleAction)} /></>
      : <>
        {(action.kind === 'request-finish-inject' || action.kind === 'tool-settled-inject' || action.kind === 'ptc-dispatch-log-replace') && <p role="note">{t(`triggers.hint.${action.kind}`)}</p>}
        {continuous && action.maxPerTurn !== undefined && <p role="note">{t('rules.continuousPolicy')}</p>}
        {host && <FormField label={t('triggers.label.capability')}><MenuSelect compact ariaLabel={t('triggers.label.capability')}
          value={typeof action.capability === 'string' ? action.capability : JSON.stringify(action.capability) ?? ''}
          disabled={context.disabled || !props.controls?.length || !props.choices.some(item => item.kind === action.kind)}
          options={(props.controls ?? []).map(item => ({ value: item.capability, label: hostCapabilityLabel(t, item.capability) }))}
          onChange={capability => {
            const next = props.controls?.find(item => item.capability === capability)
            if (!next || action.capability === capability) return
            cleared(context.fields, fieldKey + ':value')
            props.onChange({ ...action, capability, value: structuredClone(next.value) })
          }} /></FormField>}
        {action.kind === 'persona' ? <ModulePersonaCard t={t} action={action} disabled={context.disabled} onChange={props.onChange} />
          : action.kind === 'auxiliary-dispatch' ? <DispatchFields {...context} fieldKey={fieldKey} value={action} fieldOptions={entry.options} onChange={props.onChange} />
          : action.kind === 'activity' ? <ActivityActionFields t={t} options={entry.options} value={action} disabled={context.disabled} onChange={props.onChange} />
          : action.kind === 'assembly' ? <AssemblyFields {...context} fieldKey={fieldKey} value={action} onChange={next => props.onChange(next as RuleAction)} />
          : action.kind === 'tool-visibility' ? <VisibilityFields {...context} fieldKey={fieldKey} value={action} onChange={next => props.onChange(next as RuleAction)} />
          : action.kind === 'pre-step-filter' ? <MessageFilterFields {...context} fieldKey={fieldKey} value={action} onChange={next => props.onChange(next as RuleAction)} />
          : <div className={css.fields}><RuleParameterFields {...context} fieldKey={fieldKey} value={action} defaults={defaults} fieldOptions={entry.options}
          omit={['id', 'kind', ...(continuous ? ['maxPerTurn'] : []), ...(host ? ['capability'] : []), ...(control?.fixed && action.value === control.value ? ['value'] : []), ...(action.kind === 'request-params' ? ['audience', 'modelScope', 'maxTokens'] : [])]}
          configOmit={action.kind === 'inject-text' ? ['modelScope', 'promotion', 'configKind', ...usesOrder ? [] : ['order'], ...staticAudience ? [] : ['audience']] : undefined}
          onChange={next => props.onChange({ ...next, id: action.id, kind: String(next.kind ?? action.kind) } as unknown as RuleAction)} /></div>}
      </>}
  </div>
}

export function RuleStepsPanel(props: {
  sessionId?: string
  entries: readonly RuleEntry[]
  moduleId: string
  t: PromptToolTranslate
  rule: RuleDefinition
  meta: RuleEditorMeta
  engineMeta: EngineMeta
  fields: Map<string, FieldDraft>
  fieldKey: string
  canvasBrowse: RuleCanvasBrowse
  startWithActions?: boolean
  libraryOpen: boolean
  libraryId: string
  onCloseLibrary: () => void
  renderOverview?: (outline: ReactNode) => ReactNode
  onCanvasInteract: () => void
  instructionFiles: readonly CanvasInstructionFile[]
  activeInstructionId?: string
  hideNodeInspector?: boolean
  onSelectInstruction: (id: string) => void
  diagnosticActionId?: string
  diagnosticFocusToken?: object
  disabled?: boolean
  onDraft: () => void
  onChange: (rule: RuleDefinition) => void
  onMove: (path: string, index: number, offset: number) => void
}): ReactNode {
  const { t, rule, libraryOpen } = props
  const meta = useMemo(() => scopedRuleMeta(props.meta, rule.executionScope), [props.meta, rule.executionScope])
  const structureLabel = t('rules.structure')
  const disabled = props.disabled === true
  const usedIds = useMemo(() => collectActionIds([...nodeList(rule.then), ...nodeList(rule.else)]), [rule])
  const diagnosticNode = props.diagnosticActionId === undefined || !usedIds.has(props.diagnosticActionId) ? undefined : `action:${props.diagnosticActionId}`
  const [addActionKind, setAddActionKind] = useState('inject-text')
  const [addConditionKind, setAddConditionKind] = useState('')
  const [creationTarget, setCreationTarget] = useState<{ nodeId: string; kind: 'branch' | 'else' }>()
  const [activeCreation, setActiveCreation] = useState(`${props.fieldKey}:then`)
  const [libraryItem, setLibraryItem] = useState<LibraryItem>()
  const [libraryPreview, setLibraryPreview] = useState<string>()
  const libraryTrigger = useRef<HTMLButtonElement>(undefined)
  const lastDiagnosticFocus = useRef(props.diagnosticFocusToken)
  const { selection, identity } = props.canvasBrowse
  const selectedNode = useSyncExternalStore(selection.subscribe, selection.get, selection.get)
  const select = selection.set
  const graph = useMemo(() => projectRuleCanvas({ rule, meta, t, identity }), [rule, meta, t, identity, structureLabel])
  const { nodes, nodeById, targetById, idByPath, top } = graph
  const [dragPayload, setDragPayload] = useState('')
  const propertyId = useId()
  const structureHeading = useRef<HTMLHeadingElement>(null)
  const propertyHeading = useRef<HTMLDivElement>(null)
  const propertyBody = useRef<HTMLDivElement>(null)
  const focusPane = useRef<'structure' | 'properties'>(undefined)
  const handledDiagnosticNode = useRef<string>(undefined)
  const structureRef = useRef<HTMLDivElement>(null)
  const editedConditionPath = useRef<string>(undefined)
  const lastNodeKey = useRef(selectedNode)
  const startWithActions = useRef(props.startWithActions)
  const inspectingOther = props.activeInstructionId !== undefined || props.hideNodeInspector === true
  const libraryDetail = libraryOpen && !inspectingOther && lastDiagnosticFocus.current === props.diagnosticFocusToken ? libraryItem : undefined
  const selectedCanvasNode = selectedNode?.startsWith('action:') && !usedIds.has(selectedNode.slice('action:'.length)) ? undefined : selectedNode
  const shownNode = inspectingOther || libraryDetail ? undefined : selectedCanvasNode
  useLayoutEffect(() => {
    if (startWithActions.current) {
      startWithActions.current = false
      select(idByPath.get('then'))
      return
    }
    if (editedConditionPath.current !== undefined) {
      const id = idByPath.get(editedConditionPath.current)
      editedConditionPath.current = undefined
      if (id !== undefined && selectedNode !== id) {
        lastNodeKey.current = id
        focusPane.current = 'properties'
        select(id)
        return
      }
    }
    if (diagnosticNode !== handledDiagnosticNode.current) {
      handledDiagnosticNode.current = diagnosticNode
      if (diagnosticNode !== undefined) {
        lastNodeKey.current = diagnosticNode
        focusPane.current = 'properties'
        if (diagnosticNode !== selectedNode) { select(diagnosticNode); return }
      }
    }
    if (focusPane.current === 'properties') propertyHeading.current?.focus()
    if (focusPane.current === 'structure') {
      const previous = lastNodeKey.current === undefined ? undefined
        : structureRef.current?.querySelector<HTMLButtonElement>(`[data-rule-node="${CSS.escape(lastNodeKey.current)}"]`)
      const returnFocus = previous ?? structureHeading.current
      returnFocus?.focus()
    }
    focusPane.current = undefined
  }, [idByPath, diagnosticNode, selectedNode, shownNode, select])
  const [hoveredEdge, setHoveredEdge] = useState<RuleCanvasEdge>()
  const [focusedEdge, setFocusedEdge] = useState<RuleCanvasEdge>()
  const connections = useMemo(() => {
    if (!shownNode) return []
    const outgoing: RuleCanvasEdge[] = [], incoming: RuleCanvasEdge[] = []
    for (const edge of graph.edges) {
      if (edge.from === shownNode) outgoing.push(edge)
      if (edge.to === shownNode) incoming.push(edge)
    }
    return [
      { direction: 'outgoing', edges: outgoing },
      { direction: 'incoming', edges: incoming },
    ] as const
  }, [graph, shownNode])
  useLayoutEffect(() => {
    if (inspectingOther || !libraryOpen || lastDiagnosticFocus.current !== props.diagnosticFocusToken) setLibraryItem(undefined)
    lastDiagnosticFocus.current = props.diagnosticFocusToken
  }, [inspectingOther, libraryOpen, props.diagnosticFocusToken])
  const closeLibraryDetail = (restoreFocus: boolean): void => {
    const trigger = libraryTrigger.current
    setLibraryItem(undefined)
    if (restoreFocus) requestAnimationFrame(() => {
      const fallback = structureRef.current?.closest('[data-canvas-workspace]')
        ?.querySelector<HTMLButtonElement>(`[aria-controls="${CSS.escape(props.libraryId)}"]`)
      ;(trigger?.getClientRects().length ? trigger : fallback)?.focus({ preventScroll: true })
    })
    libraryTrigger.current = undefined
  }
  const openLibraryDetail = (item: LibraryItem, trigger: HTMLButtonElement): void => {
    props.onCanvasInteract()
    libraryTrigger.current = trigger
    setLibraryItem(item)
  }
  useLayoutEffect(() => { if (libraryDetail) propertyHeading.current?.focus({ preventScroll: true }) }, [libraryDetail])
  const context: StepContext = {
    sessionId: props.sessionId,
    rule,
    t, meta: props.meta, engineMeta: props.engineMeta, fields: props.fields, disabled, onDraft: props.onDraft,
    creation: { active: activeCreation, select: setActiveCreation },
    select: path => {
      lastNodeKey.current = path
      focusPane.current = 'properties'
      select(path)
      if (path === shownNode) { propertyHeading.current?.focus(); focusPane.current = undefined }
    },
  }
  const changeAt = (path: string, value: unknown): void => {
    if (!disabled) props.onChange(withValue(rule, definitionPath(path), value) as RuleDefinition)
  }

  const nextActionId = (): string => { let number = 1; while (usedIds.has(`action-${number}`)) number++; return `action-${number}` }
  const createAction = (entry: RuleEditorMeta['actions'][number], path: string, id = nextActionId()): RuleAction => {
    const action = actionDraft(entry, id, rule, meta)
    if (action.kind === 'auxiliary-dispatch') {
      props.fields.set(`${props.fieldKey}:${path}:${id}:text`, { source: '', text: '', error: t('triggers.hint.requiredPrompt') })
    }
    return action
  }
  const actionSelectable = (scopeConditional: boolean) =>
    scopeConditional ? meta.actions.filter(action => action.supportsWhen) : meta.actions

  const selectedDescriptor = shownNode === undefined ? undefined : graph.descriptors.get(shownNode)
  const shown = shownNode === undefined ? undefined : nodeById.get(shownNode)
  const conditionSelection = selectedDescriptor?.path.split(':').includes('if') === true
  const nestedCondition = conditionSelection && /:(?:all|any|notAny|not):\d+$/.test(selectedDescriptor!.path)
  const elseSelection = selectedDescriptor?.kind === 'group' && /(?:^|:)else$/.test(selectedDescriptor.path)
    && !shown?.region
  const nodeTitle = shown?.title
  const nodeIdentity = shown?.region ? shown.value : selectedDescriptor?.kind === 'action' ? selectedDescriptor.actionId
    : selectedDescriptor?.kind === 'branch' ? t('rules.steps.branchLabel')
      : selectedDescriptor?.kind === 'group' ? t('canvas.group') : undefined
  const dragKey = configIdentityKey({ moduleId: props.moduleId, configId: props.fieldKey })
  const payload = (kind: LibraryKind, name: string): string => JSON.stringify({ rule: dragKey, kind, name })
  const parsePayload = (text: string): { kind: LibraryKind; name: string } | undefined => {
    try {
      const value = JSON.parse(text) as Record<string, unknown>
      return value.rule === dragKey && (value.kind === 'condition' || value.kind === 'action' || value.kind === 'branch') && typeof value.name === 'string'
        ? { kind: value.kind, name: value.name } : undefined
    } catch { return undefined }
  }
  const targetFor = (id: string) => targetById.get(id) ?? targetById.get(`${id}:target`)
  const needsRuleCondition = rule.if == null
  const canAdd = (id: string, text: string): boolean => {
    const target = targetFor(id), item = parsePayload(text)
    if (disabled || !target || !item) return false
    if (target.path === 'else' && needsRuleCondition) return false
    if (target.kind === 'condition') return item.kind === 'condition' && meta.predicates.some(entry => entry.kind === item.name)
    if (item.kind === 'branch') return item.name === 'branch' && !target.executionPoint && meta.predicates.some(entry => entry.kind === 'scope')
    if (item.kind !== 'action') return false
    const entry = meta.additions.find(entry => entry.name === item.name)
    if (!entry || ((rule.if !== undefined || target.path.includes(':')) && !entry.supportsWhen)) return false
    if (!target.executionPoint) return true
    const action = actionDraft(entry, 'candidate', rule, meta)
    const point = ruleExecutionPoint(action, rule, meta)
    return !!point && executionPointKey(point, action) === target.executionPoint
  }
  const add = (id: string, text: string): void => {
    if (!canAdd(id, text)) return
    const target = targetFor(id)!, item = parsePayload(text)!
    if (item.kind === 'condition') {
      const example = structuredClone(meta.predicates.find(entry => entry.kind === item.name)!.example)
      const previous = valueAt(rule, target.path) as RuleCondition | undefined
      changeAt(target.path, appendCondition(props.fields, `${props.fieldKey}:${target.path}`, previous, example))
    } else if (item.kind === 'branch') {
      changeAt(target.path, [...nodeList(valueAt(rule, target.path)), { if: { scope: { audience: 'main' } }, then: [], else: [] }])
    } else {
      const list = nodeList(valueAt(rule, target.path))
      const action = createAction(meta.additions.find(entry => entry.name === item.name)!, `${target.path}:${list.length}`)
      changeAt(target.path, [...list, action])
      context.select(`action:${action.id}`)
    }
  }
  const dropNode = (id: string, text: string): void => {
    if (canAdd(id, text)) { closeLibraryDetail(false); add(id, text) }
  }

  const removeNodeDrafts = (path: string, index: number): void => {
    removeConditionDraft(props.fields, `${props.fieldKey}:${path}`, index)
  }
  const conditionRemoval = (path: string): { path: string; list?: { path: string; index: number } } | undefined => {
    const child = /^(.*):(all|any|notAny|not):(\d+)$/.exec(path)
    if (!child) return path === 'if' && rule.else === undefined ? { path } : undefined
    const [, parent, kind, index] = child
    const listPath = `${parent}:${kind}`
    if (kind === 'not' || nodeList(valueAt(rule, listPath)).length <= 1) return conditionRemoval(parent!)
    return { path, list: { path: listPath, index: Number(index) } }
  }
  const removeCondition = (path: string): void => {
    const target = conditionRemoval(path)
    if (!target) return
    if (target.list) {
      removeNodeDrafts(target.list.path, target.list.index)
    } else {
      cleared(props.fields, `${props.fieldKey}:${target.path}`)
    }
    changeAt(target.path, undefined)
  }

  const nodeLink = (id: string | undefined, actions?: ReactNode): ReactNode => {
    const node = id === undefined ? undefined : nodeById.get(id)
    if (!node) return null
    return <div key={node.id} className={css.inspectorNodeRow}>
      <Button className={css.inspectorNodeLink} onClick={() => context.select(node.id)}><IconChevronDownOutlineRegular />{node.title}</Button>
      {actions}
    </div>
  }

  const renderScope = (path: string, id: string): ReactNode => {
    const scope = nodeList(valueAt(rule, path))
    const members = nodeById.get(id)?.members
    const indexes = members
      ? members.map(id => Number(graph.descriptors.get(id)!.path.split(':').at(-1)))
      : scope.map((_, index) => index)
    const target = targetFor(id)
    const candidates = target ? meta.additions.filter(entry => canAdd(target.id, payload('action', entry.name))) : []
    const branchActions = members ? [] : candidates.filter(item => item.supportsWhen)
    const canCreateBranch = branchActions.length > 0 && meta.predicates.length > 0
    const elsePath = !members && target?.kind === 'then' ? path.replace(/then$/, 'else') : undefined
    const canCreateElse = meta.predicates.length > 0 && elsePath !== undefined && valueAt(rule, elsePath) === undefined
    const mode = creationTarget?.nodeId === id ? creationTarget.kind : 'action'
    const createBranch = mode === 'branch' && canCreateBranch
    const createElse = mode === 'else' && canCreateElse
    const missingCondition = elsePath === 'else' && needsRuleCondition
    const actions = createBranch ? branchActions : candidates
    const selected = actions.find(action => action.name === addActionKind) ?? (rule.executionScope === 'process' ? undefined : actions[0])
    const predicate = createBranch ? meta.predicates.find(item => item.kind === addConditionKind) : undefined
    const canSubmit = !disabled && (createElse ? !missingCondition : !!selected && (!createBranch || !!predicate))
    const create = (): void => {
      if (!canSubmit || !target) return
      if (createElse) {
        changeAt(elsePath, [])
        setCreationTarget(undefined)
        return
      }
      if (!selected) return
      if (!createBranch) {
        add(target.id, payload('action', selected.name))
        return
      }
      if (!predicate) return
      changeAt(path, [...scope, { if: structuredClone(predicate.example), then: [createAction(selected, `${path}:${scope.length}:then:0`)] }])
    }
    return <div className={css.inspectorFields}>
      {indexes.map((index, position) => {
        const childId = idByPath.get(`${path}:${index}`)
        const child = childId === undefined ? undefined : graph.descriptors.get(childId)
        if (!child) return null
        return nodeLink(childId, <NodeActions t={t} id={child.kind === 'action' ? child.actionId : String(index + 1)} index={position} total={indexes.length}
          disabled={disabled} onMove={offset => props.onMove(`${props.fieldKey}:${path}`, index, indexes[position + offset]! - index)} onRemove={() => {
            removeNodeDrafts(path, index)
            changeAt(child.path, undefined)
            propertyHeading.current?.focus()
          }} />)
      })}
      {target && candidates.length > 0 && <StepAdd creation={context.creation} path={`${props.fieldKey}:${path}`} label={t('configList.create')} disabled={disabled}>
        {(canCreateBranch || canCreateElse) && <div className={`${ui.segmentedFilter} ${css.stepAddModes}`} role="group" aria-label={t('configList.create')}>
          <button type="button" aria-pressed={!createBranch && !createElse} disabled={disabled} onClick={() => setCreationTarget(undefined)}>{t('canvas.action')}</button>
          {canCreateBranch && <button type="button" aria-pressed={createBranch} disabled={disabled} onClick={() => setCreationTarget({ nodeId: id, kind: 'branch' })}>{t('canvas.conditionalBranch')}</button>}
          {canCreateElse && <button type="button" aria-pressed={createElse} disabled={disabled} onClick={() => setCreationTarget({ nodeId: id, kind: 'else' })}>{t('canvas.elseBranch')}</button>}
        </div>}
        {createBranch && <FormField label={t('rules.steps.addConditionType')}>
          <MenuSelect ariaLabel={t('rules.steps.addConditionType')} value={predicate?.kind ?? ''} placeholder={t('choice.empty')} disabled={disabled}
            options={meta.predicates.map(item => ({ value: item.kind, label: triggerLabel(t, item.kind) }))} onChange={setAddConditionKind} />
        </FormField>}
        {createElse ? <p className={css.elseHint} id={`${propertyId}-else-hint`}>
          {t(missingCondition ? 'rules.steps.elseRequiresCondition' : 'rules.steps.elseHint')}
        </p> : <FormField label={t('rules.steps.addActionType')}>
          <MenuSelect ariaLabel={t('rules.steps.addActionType')} value={selected?.name ?? ''} placeholder={t('choice.empty')} disabled={disabled}
            options={actions.map(item => ({ value: item.name, label: additionLabel(t, item) }))} onChange={setAddActionKind} />
        </FormField>}
        <Button className={css.stepAddSubmit} icon data-action-hint="" variant="primary" disabled={!canSubmit} onClick={create}
          aria-label={t(createElse ? 'rules.steps.addElse' : createBranch ? 'rules.steps.addBranch' : 'rules.addAction')}
          aria-describedby={createElse ? `${propertyId}-else-hint` : undefined}>
          <IconAddOutlineRegular />
        </Button>
      </StepAdd>}
    </div>
  }

  const renderCondition = (path: string): ReactNode => {
    const value = valueAt(rule, path) as RuleCondition | undefined
    if (rule.executionScope === 'process' && value === undefined) return <p role="note">{t('rules.processUnconditional')}</p>
    const kind = Object.keys(value ?? {})[0] ?? ''
    const listPath = `${path}:${kind}`
    const children = kind === 'not' ? [0] : meta.composites.includes(kind) ? nodeList(valueAt(rule, listPath)).map((_, index) => index) : []
    const required = !conditionRemoval(path)
    return <RuleConditionFields key={path} {...context} entries={props.entries} moduleId={props.moduleId} value={value} fieldKey={`${props.fieldKey}:${path}`} meta={meta}
      required={required}
      nested={/:(?:all|any|notAny|not):\d+$/.test(path)}
      childrenLinks={children.map(index => {
        const child = `${listPath}:${index}`
        return nodeLink(idByPath.get(child), <RemoveButton label={t('rules.removeCondition')} disabled={disabled || (required && children.length === 1)} onClick={() => {
          removeCondition(child)
          if (children.length === 1) {
            focusPane.current = 'structure'
            select(undefined)
          } else propertyHeading.current?.focus()
        }} />)
      })}
      onChange={next => {
        if (next === undefined) {
          removeCondition(path)
          focusPane.current = 'structure'
          select(undefined)
        } else {
          if (selectedDescriptor?.path === path && !disabled) editedConditionPath.current = path
          changeAt(path, next)
        }
      }} />
  }

  const fileNodes = useMemo(() => instructionNodes(props.instructionFiles, props.activeInstructionId, 2, top),
    [props.instructionFiles, props.activeInstructionId, top])

  const libraryPayload = libraryDetail && payload(libraryDetail.kind, libraryDetail.name)
  const libraryOptions = useMemo(() => libraryDetail && libraryTargetOptions(graph, rule, t), [libraryDetail, graph, rule, t])
  const libraryTargets = libraryPayload && libraryOptions ? libraryOptions.filter(target => canAdd(target.id, libraryPayload)) : []
  const inspectorTitle = selectedDescriptor?.kind === 'condition'
    ? t(shown?.ruleEntry ? 'canvas.ruleEntry' : 'canvas.condition')
    : libraryDetail?.label ?? nodeTitle ?? t('rules.ruleEditor')
  const actionEditor = selectedDescriptor?.kind === 'action' ? {
    action: selectedDescriptor.value,
    path: selectedDescriptor.path,
    entry: meta.actions.find(item => item.kind === selectedDescriptor.value.kind),
    choices: actionSelectable(rule.if !== undefined || selectedDescriptor.path.split(':').length > 2),
    fieldKey: `${props.fieldKey}:${selectedDescriptor.path}:${selectedDescriptor.actionId}`,
    onChange: (action: RuleAction) => changeAt(selectedDescriptor.path, action),
  } : undefined
  useLayoutEffect(() => {
    setHoveredEdge(undefined)
    setFocusedEdge(undefined)
    propertyBody.current?.scrollTo(0, 0)
  }, [shownNode, actionEditor?.action.kind])
  const selectCanvasNode = (id: string): void => {
    closeLibraryDetail(false)
    props.onCanvasInteract()
    context.select(id)
  }
  const outlineItem = (path: string): ReactNode => {
    const id = idByPath.get(path)
    if (!id) return null
    const node = nodeById.get(id)!
    const descriptor = graph.descriptors.get(id)!
    const scope = path.split(':').at(-1)
    const branch = scope === 'then' || scope === 'else' ? scope : undefined
    let children: string[] = []
    if (branch) {
      children = nodeList(valueAt(rule, path)).map((_, index) => `${path}:${index}`)
    } else if (descriptor.kind === 'branch') {
      children = [`${path}:if`, `${path}:then`, `${path}:else`]
    } else if (descriptor.kind === 'group' && descriptor.value) {
      const [operator, operands] = Object.entries(descriptor.value)[0]!
      children = (operator === 'not' ? [operands] : nodeList(operands)).map((_, index) => `${path}:${operator}:${index}`)
    }
    const label = descriptor.kind === 'branch' ? t('canvas.conditionalBranch')
      : descriptor.kind === 'condition' && node.value ? conditionSummary(t, descriptor.value) : node.title
    return <li key={id} data-branch={branch}>
      <button type="button" className={css.outlineLink} data-node-kind={node.kind}
        aria-current={id === selectedNode || undefined} onClick={() => selectCanvasNode(id)}>
        <span>{label}</span>
        {descriptor.kind === 'action' && <code>{descriptor.actionId}</code>}
      </button>
      {children.length > 0 && <ol>{children.map(outlineItem)}</ol>}
    </li>
  }
  const removeNode = selectedDescriptor && (elseSelection || selectedDescriptor.kind !== 'group'
      || conditionSelection) && (!conditionSelection || valueAt(rule, selectedDescriptor.path) !== undefined) &&
      <Button icon className={css.removeNode} data-danger data-action-hint="" disabled={disabled || conditionSelection && !conditionRemoval(selectedDescriptor.path)}
        aria-label={t(elseSelection ? 'rules.steps.removeElse' : conditionSelection ? nestedCondition ? 'rules.removeCondition' : 'rules.clearCondition'
          : selectedDescriptor.kind === 'action' ? 'rules.removeActionShort' : 'rules.steps.remove', { id: nodeTitle ?? selectedDescriptor.path })}
        onClick={() => {
          const path = selectedDescriptor.path
          if (conditionSelection) removeCondition(path)
          else {
            const entry = /^(.*):(\d+)$/.exec(path)
            if (entry) removeNodeDrafts(entry[1]!, Number(entry[2]))
            else cleared(props.fields, `${props.fieldKey}:${path}`)
            changeAt(path, undefined)
          }
          focusPane.current = 'structure'
          select(undefined)
        }}><IconTrashOutlineRegular /></Button>
  return <div className={css.ruleCanvas} data-node-open={shownNode !== undefined || libraryDetail !== undefined || undefined}
    data-rule-steps onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    if (!(event.target instanceof Element) ||
      !event.target.closest('[data-node-inspector], [data-rule-stage]')) return
    if (!libraryDetail && shownNode === undefined) return
    event.stopPropagation()
    event.preventDefault()
    if (libraryDetail) { closeLibraryDetail(true); return }
    focusPane.current = 'structure'
    select(undefined)
  }}>
    {props.renderOverview?.(<div className={css.ruleOutline}>
      <h4>{structureLabel}</h4>
      <ol>{['if', 'then', 'else'].map(outlineItem)}</ol>
    </div>)}
    <div className={css.steps} ref={structureRef}>
    <h3 ref={structureHeading} tabIndex={-1} className={css.canvasAccessibleHeading}>{structureLabel}</h3>
    {props.diagnosticActionId !== undefined && diagnosticNode === undefined && <p role="status">{t('diagnostics.targetUnavailable')}</p>}
    <div className={css.canvasLayout} data-library-open={libraryOpen || undefined}>
    <RuleLibrary t={t} meta={meta} libraryOpen={libraryOpen} libraryId={props.libraryId} onCloseLibrary={props.onCloseLibrary}
      selected={libraryDetail} onSelect={openLibraryDetail} onBrowse={() => closeLibraryDetail(false)} disabled={disabled} payload={payload} setDragPayload={setDragPayload} />
    <RuleEditorCanvas t={t} nodes={nodes} fileNodes={fileNodes} edges={graph.edges} viewport={props.canvasBrowse.view}
      revealToken={diagnosticNode && diagnosticNode === shownNode ? props.diagnosticFocusToken : undefined}
      activeInstructionId={props.activeInstructionId} selectedNodeId={props.renderOverview ? undefined : libraryDetail ? libraryPreview : selectedCanvasNode}
      onSelectInstruction={id => { closeLibraryDetail(false); props.onSelectInstruction(id) }}
      onSelect={selectCanvasNode} previewEdge={hoveredEdge ?? focusedEdge}
      onPaneClick={() => {
        closeLibraryDetail(false)
        props.onCanvasInteract()
        if (shownNode !== undefined) select(undefined)
      }}
      canDropNode={(id, data) => canAdd(id, data || dragPayload)} onDropNode={dropNode} />
    </div>
    </div>
    <section className={css.ruleProperties} data-node-inspector data-canvas-obstacle="right" aria-labelledby={`${propertyId}-heading`}>
      <header className={css.inspectorHeading}>
        <div>
          <div className={css.inspectorTitle} role="heading" aria-level={3} aria-label={inspectorTitle}
            id={`${propertyId}-heading`} ref={propertyHeading} tabIndex={-1} data-overflow-hint={inspectorTitle}>
            {actionEditor?.entry && actionEditor.choices.length > 1
              ? <MenuSelect compact className={css.actionType} aria-describedby={`${propertyId}-heading`} ariaLabel={t('triggers.actionType')} value={actionEditor.action.kind}
                disabled={disabled} options={actionEditor.choices.map(item => ({ value: item.kind, label: triggerLabel(t, item.kind, 'action') }))}
                onChange={kind => {
                  const next = actionEditor.choices.find(item => item.kind === kind)!
                  cleared(context.fields, actionEditor.fieldKey)
                  actionEditor.onChange(createAction(next, actionEditor.path, actionEditor.action.id))
                }} />
              : <span data-hint-text>{inspectorTitle}</span>}
          </div>
          {nodeIdentity && <small data-overflow-hint={nodeIdentity}
            data-action-hint={selectedDescriptor?.kind === 'group' && !shown?.region ? selectedDescriptor.path : undefined}
            tabIndex={selectedDescriptor?.kind === 'action' || selectedDescriptor?.kind === 'group' ? 0 : undefined}>
            <span data-hint-text>{selectedDescriptor?.kind === 'action' && 'ID '}{nodeIdentity}</span>
          </small>}
        </div>
        {removeNode}
        <Button icon data-action-hint="" aria-label={t('rules.closePanel', { name: inspectorTitle })} onClick={() => {
          if (libraryDetail) closeLibraryDetail(true)
          else { focusPane.current = 'structure'; select(undefined) }
        }}><IconCloseFillRegular /></Button>
      </header>
      {connections.some(group => group.edges.length) && <div className={css.connections} key={shownNode}>
        {connections.map(({ direction, edges }) => {
          if (!edges.length) return null
          const outgoing = direction === 'outgoing'
          const label = t(outgoing ? 'canvas.outgoing' : 'canvas.incoming')
          return <section key={direction} data-direction={direction} aria-label={label}>
            <h4>{label}{edges.length > 1 && ` · ${edges.length}`}</h4>
            {edges.map(edge => {
              const target = nodeById.get(outgoing ? edge.to : edge.from)!
              const omitBranchLabel = target.id.startsWith('scope:') && graph.descriptors.get(edge.to)?.kind !== 'unknown'
              const detail = target.kind === 'action' ? target.noticeIdentity : target.value
              const subtitle = [!omitBranchLabel && edge.label, target.ruleEntry && t('canvas.ruleEntry'), detail].filter(Boolean).join(' · ')
              return <button key={target.id} type="button" data-neighbor={target.id} data-link={edge.kind} data-preview={(hoveredEdge ?? focusedEdge) === edge || undefined}
                onPointerMove={event => { if (event.pointerType !== 'touch' && hoveredEdge !== edge) setHoveredEdge(edge) }}
                onPointerLeave={() => setHoveredEdge(undefined)}
                onFocus={event => {
                  if (!event.currentTarget.matches(':focus-visible')) return
                  setHoveredEdge(undefined)
                  setFocusedEdge(edge)
                }}
                onBlur={() => setFocusedEdge(undefined)}
                onClick={() => selectCanvasNode(target.id)}>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2 8h12m-5-5 5 5-5 5" />
                </svg>
                <span><strong>{target.title}</strong>{subtitle && <small>{subtitle}</small>}</span>
              </button>
            })}
          </section>
        })}
      </div>}
      <div className={css.inspectorBody} ref={propertyBody}>
      {libraryDetail && libraryPayload && <LibraryProperties key={libraryPayload} t={t} item={libraryDetail} targets={libraryTargets} disabled={disabled} onPreview={setLibraryPreview}
        onAdd={target => { closeLibraryDetail(libraryDetail.kind !== 'action'); add(target, libraryPayload) }} />}
      {!libraryDetail && shownNode === undefined && <p>{t('rules.chooseNode')}</p>}
      {actionEditor && <ActionFields key={actionEditor.action.id} context={context} {...actionEditor} controls={meta.hostControls} />}
      {selectedDescriptor?.kind === 'group' && /(?:^|:)(then|else)$/.test(selectedDescriptor.path) &&
        shownNode && renderScope(selectedDescriptor.path, shownNode)}
      {selectedDescriptor && (selectedDescriptor.kind === 'condition' || selectedDescriptor.kind === 'group' && selectedDescriptor.path.includes('if')) &&
        renderCondition(selectedDescriptor.path)}
      {selectedDescriptor?.kind === 'branch' && <div className={css.inspectorFields}>
        {renderCondition(`${selectedDescriptor.path}:if`)}
        {nodeLink(idByPath.get(`${selectedDescriptor.path}:then`))}
        {nodeLink(idByPath.get(`${selectedDescriptor.path}:else`))}
      </div>}
      {selectedDescriptor?.kind === 'unknown' && <><p role="note">{t('rules.unknown')}</p><TriggerJsonField {...context} value={selectedDescriptor.value} shape="object"
        fieldKey={`${props.fieldKey}:${selectedDescriptor.path}`} label={t(conditionSelection ? 'triggers.conditionJson' : 'rules.rawAction')} onChange={value => changeAt(selectedDescriptor.path, value)} /></>}
      {!libraryDetail && <details className={css.propertySummary}>
        <summary><IconChevronDownOutlineRegular className={ui.chevron} />{t('rules.ruleOverview')}</summary>
        <p>{rule.name || rule.id}</p>
        <p>{conditionSummary(t, rule.if)}</p>
      </details>}
      </div>
    </section>
  </div>
}
