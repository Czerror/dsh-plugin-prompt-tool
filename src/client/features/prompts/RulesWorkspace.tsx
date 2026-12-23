import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { RuleDefinition } from '../../../shared/rules.ts'
import type { InjectionPoint } from '../../../shared/capabilities/module-configuration.ts'
import type { ModuleConfigOrderEntry } from '../../../shared/module-config-order.ts'
import { configIdentityKey } from '../../../shared/module-config-order.ts'
import type { DraftsPort, HostApiPort, InstructionFilesPort, ModuleActionsPort, ModuleFactsPort, NoticePort, RuleEditingPort } from '../../data/store-ports.ts'
import { useModuleRuleEditors, type ModuleRuleEditor } from '../../data/use-rule-editor.ts'
import { moduleDeclares, writableModuleTargets } from '../../data/module-subject.ts'
import { useModuleConfigOrder } from '../../data/use-module-config-order.ts'
import type { RuleDiagnosticsSession, RuleDiagnosticTarget } from '../../data/rule-diagnostics-session.ts'
import { configPositionKey, swapConfigOrder } from '../../data/prompt-config-order.ts'
import { canSubmitRules, hasRuleFields, invalidateRules, rulesDirty } from '../../data/rule-drafts.ts'
import { availableRuleId, copyDisabledRule } from '../../data/rule-copy.ts'
import { instructionFileIdOf } from '../../data/prompt-config-content.ts'
import { ruleFacts, type RuleFacts } from '../../data/rule-facts.ts'
import { isModuleSettingsCard, moduleSettingsLayers, toolSettingsDeclared, type LayerCardView } from '../../data/layer-cards.ts'
import type { PromptConfigDraft } from '../../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { CanvasChoiceContext, MenuSelect } from '../../ui/MenuSelect.tsx'
import { SearchInput } from '../../ui/SearchInput.tsx'
import { Button } from '../../ui/Button.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { ModulePickerCards } from '../modules/ModuleSwitcher.tsx'
import type { ConfigPageBrowse, WorkspaceSidebar } from '../../app/workspace/workspace-browse-state.ts'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconClearFilterOutlineRegular, IconCloseFillRegular,
  IconLocateOutlineRegular, IconRefreshOutlineRegular, IconUndoOutlineRegular,
} from '../../ui/icons.tsx'
import { ActivityIcon, BlocksIcon, LibraryBigIcon, ListChecksIcon, PanelLeftCloseIcon } from './canvas-sidebar-icons.tsx'
import { InstructionFileInspector } from './InstructionFileInspector.tsx'
import { InstructionCanvas, type CanvasInstructionFile } from './RuleCanvas.tsx'
import { LAYER_LABEL_KEYS, translateLabel } from './prompt-config-policy.ts'
import { RuleCard, RuleRetryActions } from './RuleCard.tsx'
import { includeRule } from '../../data/rule-batch.ts'
import { RuleBatchMenu } from './RuleBatchMenu.tsx'
import { ruleFeedback } from './rule-feedback.ts'
import { useTemplateCreate } from './useTemplatePicker.tsx'
import ui from '../../ui/controls.module.css'
import css from './rules.module.css'

const ruleSearchText = new WeakMap<RuleDefinition, string>()
const factsOf = new WeakMap<RuleDefinition, RuleFacts>()

function searchableRule(rule: RuleDefinition): string {
  let text = ruleSearchText.get(rule)
  if (text === undefined) {
    text = JSON.stringify(rule).toLowerCase()
    ruleSearchText.set(rule, text)
  }
  return text
}

function selectedRuleIdentity(expanded: string | undefined): [string, string] | undefined {
  if (!expanded?.startsWith('[')) return undefined
  try {
    const identity: unknown = JSON.parse(expanded)
    if (Array.isArray(identity) && identity.length === 2 && typeof identity[0] === 'string' && typeof identity[1] === 'string') {
      return [identity[0], identity[1]]
    }
  } catch {
  }
}

function ModuleBrowser({ store, t, open, scope, onBrowse, feedback }: {
  store: RulesWorkspaceProps['store']; t: PromptToolTranslate; open: boolean; scope: string
  onBrowse: (id: string, ruleKey?: string) => void; feedback: ReactNode
}): ReactNode {
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => { if (open) search.current?.focus({ preventScroll: true }) }, [open])
  return <ModulePickerCards store={store} t={t} open={open} query={query} scope={scope} onBrowse={onBrowse}
    feedback={feedback} search={<div>
      <SearchInput inline ref={search} aria-label={t('rules.moduleSearch')} placeholder={t('rules.moduleSearch')} value={query}
        onChange={event => setQuery(event.currentTarget.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || !query.trim()) return
          const results = event.currentTarget.closest('aside')?.querySelectorAll<HTMLButtonElement>('[data-module-browse]')
          const exact = Array.from(results ?? []).find(button => button.dataset.moduleBrowse?.toLowerCase() === query.trim().toLowerCase())
          const target = exact ?? (results?.length === 1 ? results[0] : undefined)
          if (target && target.getAttribute('aria-disabled') !== 'true') { event.preventDefault(); target.click() }
        }} />
    </div>} />
}

interface RulesWorkspaceProps {
  store: ModuleFactsPort & DraftsPort & RuleEditingPort & InstructionFilesPort & NoticePort & ModuleActionsPort & HostApiPort
  t: PromptToolTranslate
  renderDiagnostics?: () => ReactNode
  browse: ConfigPageBrowse
  diagnostics: RuleDiagnosticsSession
  sessionId?: string
  onReturnToDiagnostics?: () => void
  createdHidden?: boolean; onShowCreated?: () => void
  beforeCards?: ReactNode
  onViewFilterChange: (value: string) => void
  renderLayerSettings?: (layer: string, config: PromptConfigDraft, moduleId: string, onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void) => ReactNode
  renderInstructionSettings?: (config: PromptConfigDraft) => ReactNode
  hasLayerSettings?: (layer: string, moduleId: string) => boolean
  layerCards?: (layer: string, moduleId: string) => readonly LayerCardView[]
  renderModuleSettings?: (moduleId: string, layer: string, onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void) => ReactNode
}

export function RulesWorkspace(props: RulesWorkspaceProps): ReactNode {
  const { store, t, browse } = props

  const workspace = useRef<HTMLDivElement>(null)
  const saveInstruction = useRef<() => void>(undefined)
  const [fileSelection, setFileSelection] = useState<{ id: string; owner: typeof store.getInstructionPool; contextId: string | null }>()
  const [settingsSelection, setSettingsSelection] = useState<{ moduleId: string; layer: InjectionPoint; owner: typeof store.editorDrafts }>()
  const settingsTitleId = useId()
  const settingsHeading = useRef<HTMLHeadingElement>(null)
  const settingsTrigger = useRef<HTMLButtonElement>(undefined)
  const { expanded, sidebar = 'rules', moduleFilter: requestedModule, diagnosticTarget, moduleNavigation } = browse
  const showList = sidebar === 'rules'
  const libraryOpen = sidebar === 'library'
  const panelOpen = showList || sidebar === 'modules' || sidebar === 'diagnostics'
  const nav = useRef<HTMLDivElement>(null)
  const listPaneId = useId()
  const dismissDrawer = useRef<() => void>(undefined)
  const modulePaneId = useId()
  const diagnosticPaneId = useId()
  const libraryId = useId()
  const libraryToggle = useRef<HTMLButtonElement>(null)
  const allModules = browse.allModules === true
  const { getEnableState, retryEnable } = store.moduleActions
  const { busy: modulePending, error: enableError, publication: enablePublication, refreshFailed: enableRefreshFailed } =
    useSyncExternalStore(store.subscribe, getEnableState, getEnableState)
  const [orderFeedback, setOrderFeedback] = useState('')
  const modules = store.meta.modules ?? []
  const moduleNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { name, id } of modules) counts.set(name || id, (counts.get(name || id) ?? 0) + 1)
    return new Map(modules.map(({ name, id }) =>
      [id, name && name !== id && counts.get(name)! > 1 ? `${name} · ${id}` : name || id]))
  }, [modules])
  const moduleFilter = requestedModule !== undefined && moduleNames.has(requestedModule) ? requestedModule : undefined
  const enabledModules = modules.filter(module => module.enabled === true)
  const enabledIds = new Set(enabledModules.map(module => module.id))
  const [editingModule, editingKey] = (!moduleFilter && !allModules ? selectedRuleIdentity(expanded) : undefined) ?? []
  const pinnedModule = editingModule !== undefined && !enabledIds.has(editingModule) && editingModule !== diagnosticTarget?.moduleId ? editingModule : undefined
  const creationRecovery = (): string => {
    if (!showList) return ''
    let ids = ''
    for (const [id, draft] of store.editorDrafts.rules) {
      if (draft.pending?.retryCreate || draft.retryCreate) ids += id + '\0'
    }
    return ids
  }
  const creationRecoveryIds = useSyncExternalStore(store.subscribe, creationRecovery, creationRecovery)
  const ownerIds = (moduleFilter ? modules.filter(module => module.id === moduleFilter)
    : allModules ? modules : modules.filter(module => enabledIds.has(module.id) || module.id === diagnosticTarget?.moduleId || module.id === pinnedModule))
    .filter(module => moduleDeclares(modules, module.id, 'rules') !== false).map(module => module.id)
  const ownersRef = useRef<ModuleRuleEditor[]>([])
  const order = useModuleConfigOrder(t, async () => {
    const activeIds = new Set(ownersRef.current.map(owner => owner.moduleId))
    for (const [id, draft] of store.editorDrafts.rules) {
      if (enabledIds.has(id) && !activeIds.has(id) && draft.loaded) {
        invalidateRules(draft, 'settings')
        store.publishDrafts(id)
      }
    }
    return (await Promise.all(ownersRef.current.filter(owner => enabledIds.has(owner.moduleId)).map(owner => owner.editor.load(true)))).every(Boolean)
  })
  const recoveryIds = creationRecoveryIds ? creationRecoveryIds.slice(0, -1).split('\0') : []
  const feedbackOwners = useModuleRuleEditors(store, [...ownerIds, ...recoveryIds], t)
  const owners = recoveryIds.length ? feedbackOwners.slice(0, ownerIds.length) : feedbackOwners
  const diagnosticOwner = owners.find(owner => owner.moduleId === diagnosticTarget?.moduleId)
  const diagnosticEntry = diagnosticOwner?.draft.entries.find(entry => !entry.deleted && (entry.previousId ?? entry.value.id) === diagnosticTarget?.ruleId)
  const diagnosticKey = diagnosticEntry && diagnosticOwner && configIdentityKey({ moduleId: diagnosticOwner.moduleId, configId: diagnosticEntry.key })
  const handledDiagnostic = useRef<RuleDiagnosticTarget>(undefined)
  ownersRef.current = owners
  const revisionKey = () => JSON.stringify(owners.map(owner => [owner.moduleId, owner.draft.revisions?.settings]))
  const revisions = revisionKey()
  const [discard, setDiscard] = useState<string>()
  const writableIds = useMemo(() => new Set(store.meta.modules?.filter(module => module.facts?.editable).map(module => module.id)), [store.meta.modules])
  const readOnly = (id: string): boolean => !writableIds.has(id)
  const needsOrderBlock = (draft: ModuleRuleEditor['draft']): boolean =>
    draft.busy !== undefined || draft.pending !== undefined || draft.remote !== undefined || rulesDirty(draft)
  const orderBlocked = () => showList && enabledModules.some(({ id }) => {
    const draft = store.editorDrafts.rules.get(id)
    return draft !== undefined && needsOrderBlock(draft)
  })
  const blocked = useSyncExternalStore(store.subscribe, orderBlocked, orderBlocked)
  const sortDisabled = order.busy || modulePending || blocked
  const query = browse.filter.trim().toLowerCase(), view = browse.viewFilter
  const changeFilter = (value: string): void => {
    browse.filter = value
    browse.publish()
  }
  const created = useRef<string>(undefined)
  const select = (key: string | undefined): void => {
    if (key !== created.current) created.current = undefined
    if (key !== expanded) setSettingsSelection(undefined)
    browse.expanded = key
    browse.publish()
  }
  const enabledModuleKey = enabledModules.map(module => module.id).join('\u0000')
  useEffect(() => { order.reset() }, [enabledModuleKey, order.reset])
  useEffect(() => { void order.load() }, [revisions, enabledModuleKey, store.moduleContentRevision, order.load])
  const saveOrder = async (sourceId: string, targetId: string): Promise<boolean> => {
    const cards = order.configs
    if (sortDisabled || order.snapshot === undefined || orderBlocked()) return false
    const next = swapConfigOrder(cards, sourceId, targetId)
    if (next === cards) return false
    return order.save(next)
  }
  const factsFor = (rule: RuleDefinition): RuleFacts => {
    let facts = factsOf.get(rule)
    if (facts === undefined) { facts = ruleFacts(rule); factsOf.set(rule, facts) }
    return facts
  }
  const orderByIdentity = new Map(order.snapshot?.entries.map((entry, index) => [configIdentityKey(entry), { entry, index }]) ?? [])
  const rows = owners.flatMap(owner => (owner.moduleId === pinnedModule
    ? owner.draft.entries.filter(entry => entry.key === editingKey)
    : owner.draft.entries).map(entry => ({ ...owner, entry,
    key: configIdentityKey({ moduleId: owner.moduleId, configId: entry.key }),
    identity: configIdentityKey({ moduleId: owner.moduleId, configId: entry.previousId ?? entry.value.id }),
    facts: factsFor(entry.value),
  }))).filter(({ entry }) => !entry.deleted)
  const layerMatches = new Map<string, boolean>()
  const matchesLayer = (moduleId: string, layer: InjectionPoint): boolean => {
    const key = `${moduleId}:${layer}`
    let result = layerMatches.get(key)
    if (result === undefined) {
      result = props.layerCards?.(layer, moduleId)?.some(card => card.searchText.includes(query)) ?? false
      layerMatches.set(key, result)
    }
    return result
  }
  const visibleRows = rows.filter(({ entry, moduleId: id, facts }) =>
    (moduleFilter !== undefined || allModules || enabledIds.has(id))
    && (view === 'all' || view === 'context-activation' && facts.contextActivation || entry.value.layer === view)
    && (!query || id.toLowerCase().includes(query) || searchableRule(entry.value).includes(query) || entry.value.layer !== undefined && matchesLayer(id, entry.value.layer)))
  const entries = [...visibleRows]
  const diagnosticRow = rows.find(row => row.key === diagnosticKey)
  if (diagnosticRow && !entries.includes(diagnosticRow)) entries.push(diagnosticRow)
  entries.sort((a, b) => (orderByIdentity.get(a.identity)?.index ?? Number.MAX_SAFE_INTEGER) - (orderByIdentity.get(b.identity)?.index ?? Number.MAX_SAFE_INTEGER))
  const ruleNames = new Map<string, Map<string, number>>()
  for (const { moduleId, entry } of rows) {
    const name = entry.value.name || entry.value.id
    const sources = ruleNames.get(name)
    if (!sources) ruleNames.set(name, new Map([[moduleId, 1]]))
    else sources.set(moduleId, (sources.get(moduleId) ?? 0) + 1)
  }
  const settingsModule = settingsSelection?.owner === store.editorDrafts && props.renderModuleSettings
    ? enabledModules.find(module => module.id === settingsSelection.moduleId && (!moduleFilter || module.id === moduleFilter)
      && module.broken === undefined && module.renderable !== false
      && moduleSettingsLayers(module).has(settingsSelection.layer)) : undefined
  const activeSettings = settingsModule === undefined ? undefined : settingsSelection
  const settingOwners = showList ? new Map(owners.map(owner => [owner.moduleId, owner])) : undefined
  const moduleSettings = settingOwners === undefined || props.renderModuleSettings === undefined ? [] : enabledModules.flatMap(module => {
    if (moduleFilter && module.id !== moduleFilter) return []
    if (module.broken !== undefined || module.renderable === false) return []
    const owner = settingOwners.get(module.id)
    if (moduleDeclares(store.meta.modules, module.id, 'rules') !== false && (!owner?.draft.loaded || owner.draft.error || owner.draft.publicationPending)) return []
    const layers = new Set((owner?.draft.entries ?? []).filter(entry => !entry.deleted)
      .map(entry => entry.value.layer))
    const missing = [...moduleSettingsLayers(module)].filter(layer => !layers.has(layer) && (view === 'all' || view === layer))
    if (missing.length === 0) return []
    const name = `${module.name ?? ''} ${module.id}`.toLowerCase()
    const visible = missing.filter(layer => !query || name.includes(query)
      || props.layerCards?.(layer, module.id)?.some((card) => card.kind !== 'param'
        && isModuleSettingsCard(card, toolSettingsDeclared(module)) && card.searchText.includes(query)))
    return visible.length === 0 ? [] : [{ moduleId: module.id, name: moduleNames.get(module.id), layers: visible }]
  })
  const pendingKeys = new Map<string, Set<string>>()
  if (showList) for (const { moduleId, draft } of owners) {
    const saved = new Map(draft.saved.map(rule => [rule.id, rule.enabled !== false]))
    for (const entry of draft.entries) {
      if (entry.previousId === null || saved.get(entry.previousId) !== (entry.value.enabled !== false) || hasRuleFields(draft, entry.key)) {
        includeRule(pendingKeys, moduleId, entry.key)
      }
    }
  }
  const winnerBlocks = new Map<string, boolean>()
  const winnerBlocked = (draft: ModuleRuleEditor['draft']): boolean => !canSubmitRules(draft) || rulesDirty(draft)
  const visibleIdentities = new Set(showList ? visibleRows.map(row => row.identity) : [])
  const peersByPosition = new Map<string, ModuleConfigOrderEntry[]>()
  const peerIndex = new Map<string, number>()
  for (const item of showList ? order.snapshot?.entries ?? [] : []) {
    const identity = configIdentityKey(item)
    if (!visibleIdentities.has(identity)) continue
    const position = configPositionKey(item)
    const peers = peersByPosition.get(position) ?? []
    peerIndex.set(identity, peers.length)
    peers.push(item)
    peersByPosition.set(position, peers)
  }
  const moveButtons = (identity: string, entry: ModuleConfigOrderEntry | undefined, id: string): ReactNode => {
    const peers = entry === undefined ? undefined : peersByPosition.get(configPositionKey(entry))
    const index = peerIndex.get(identity)
    return [-1, 1].map(delta => {
      const target = index === undefined ? undefined : peers?.[index + delta]
      const label = t(delta < 0 ? 'rules.moveUp' : 'rules.moveDown', { id })
      const unavailable = sortDisabled || entry === undefined || target === undefined || readOnly(entry.moduleId) || readOnly(target.moduleId)
      return <button key={delta} type="button" className={css.ruleMove} data-direction={delta < 0 ? 'up' : 'down'} aria-label={label}
        data-action-hint={`${t(delta < 0 ? 'card.moveUp' : 'card.moveDown')}\n${id}`}
        aria-disabled={unavailable} tabIndex={unavailable ? -1 : undefined}
        onClick={event => {
          event.stopPropagation()
          if (unavailable) return
          const trigger = event.currentTarget
          setOrderFeedback('')
          void saveOrder(identity, configIdentityKey(target)).then(saved => {
            if (saved) setOrderFeedback(t('rules.orderSaved', { id }))
            requestAnimationFrame(() => { if (document.activeElement === document.body) trigger.focus({ preventScroll: true }) })
          })
        }}><IconChevronDownOutlineRegular /></button>
    })
  }
  const duplicate = ({ moduleId, draft, editor }: ModuleRuleEditor, rule: RuleDefinition): void => {
    const id = availableRuleId(rule.id + '-copy', draft.entries.filter(entry => !entry.deleted).map(entry => entry.value.id))
    select(configIdentityKey({ moduleId, configId: editor.add(copyDisabledRule(rule, id)) }))
  }
  const create = useTemplateCreate({
    store,
    t,
    targets: writableModuleTargets(store.meta.modules).sort((a, b) => a.id.localeCompare(b.id)),
    onCreated: (moduleId, configKey) => {
      if (browse.moduleFilter || !enabledIds.has(moduleId)) browse.moduleFilter = moduleId
      browse.diagnosticTarget = undefined
      browse.diagnosticReturn = undefined
      browse.sidebar = 'rules'
      const key = configIdentityKey({ moduleId, configId: configKey })
      created.current = key
      openRule(key)
    },
  })
  const files = useMemo(() => store.instructionCards.flatMap(config => {
    const id = instructionFileIdOf(config)
    if (id === undefined) return []
    const path = String(config.params?.displayPath ?? config.params?.file ?? '')
    const name = store.instructionPolicy.policy.files?.[id]?.name || path.split(/[\\/]/).pop() || config.name || id
    const summary = t(config.params?.scope === 'global' ? 'rules.globalInstruction' : 'rules.workspaceInstruction')
    return [{ id, path, name, summary, enabled: config.enabled !== false && config.agentControl?.enabled !== false } satisfies CanvasInstructionFile]
  }), [store.instructionCards, store.instructionPolicy.policy, t])
  const contextId = files.length ? store.getInstructionPool().contextId : null
  const activeFile = fileSelection?.owner === store.getInstructionPool && fileSelection.contextId === contextId
    ? store.instructionCards.find(config => instructionFileIdOf(config) === fileSelection.id) : undefined
  const activeFileId = activeFile && instructionFileIdOf(activeFile)
  const closeInstruction = (restoreFocus: boolean): void => {
    if (!activeFileId) return
    saveInstruction.current?.()
    setFileSelection(undefined)
    if (restoreFocus) workspace.current?.querySelector<HTMLButtonElement>(`[data-instruction-file-id="${CSS.escape(activeFileId)}"]`)?.focus({ preventScroll: true })
  }
  const closeSettings = (restoreFocus: boolean): void => {
    if (!settingsSelection) return
    setSettingsSelection(undefined)
    if (!restoreFocus) return
    const trigger = settingsTrigger.current
    const fallback = nav.current?.querySelector<HTMLButtonElement>(`[aria-controls="${CSS.escape(listPaneId)}"]`)
    ;(trigger?.getClientRects().length ? trigger : fallback)?.focus({ preventScroll: true })
  }
  const closeRightEditor = (): void => { closeInstruction(false); closeSettings(false) }
  const openInstruction = (id: string): void => {
    if (id !== activeFileId) saveInstruction.current?.()
    closeSettings(false)
    dismissDrawer.current?.()
    setFileSelection({ id, owner: store.getInstructionPool, contextId })
  }
  const fileInspector = activeFile && <InstructionFileInspector key={activeFileId} store={store} t={t} config={activeFile}
    leaveSave={saveInstruction} renderInstructionSettings={props.renderInstructionSettings} onClose={closeInstruction} />
  const selected = rows.find(row => row.key === expanded)
  const selectedSources = selected && ruleNames.get(selected.entry.value.name || selected.entry.value.id)
  useEffect(() => {
    if (moduleNavigation === undefined && expanded === undefined && entries[0]) select(entries[0].key)
  })
  const list = useRef<HTMLUListElement>(null)
  const selectedButton = useRef<HTMLButtonElement>(null)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const workspaceHeading = useRef<HTMLHeadingElement>(null)
  const focus = useRef<'list' | 'detail' | 'action' | 'row'>(undefined)
  const saveSelected = useRef<() => void>(undefined)
  const scrollRestored = useRef(false)
  const openRule = (key: string): void => {
    closeRightEditor()
    if (key !== expanded) saveSelected.current?.()
    focus.current = 'detail'
    select(key)
  }
  const clearFilters = (): void => {
    browse.filter = ''
    browse.viewFilter = 'all'
    browse.rulesScroll = 0
  }
  const resetFilters = (): void => {
    clearFilters()
    focus.current = 'list'
    browse.publish()
  }
  const filtered = !!query || view !== 'all'
  const outOfScope = selected && !visibleRows.includes(selected)
  const loaded = owners.every(owner => owner.draft.loaded)
  const empty = loaded && !entries.length && !moduleSettings.length
  const noActive = !allModules && !moduleFilter && !enabledModules.length
  const showReturn = outOfScope && (!empty || created.current === selected.key)
  const offerTemplate = empty && !filtered && !noActive && !showReturn
  const enteringModule = useRef<string>(undefined)
  useLayoutEffect(() => {
    if (!loaded || !moduleFilter || enteringModule.current !== moduleFilter) return
    enteringModule.current = undefined
    if (empty && filtered) {
      clearFilters()
      browse.publish()
    }
  })
  useLayoutEffect(() => {
    if (browse.moduleNavigation !== undefined && store.meta.layers.length > 0) {
      const moduleId = browse.moduleNavigation
      browse.moduleNavigation = undefined
      if (modules.some(module => module.id === moduleId)) {
        browse.diagnosticTarget = undefined
        dismissDrawer.current?.()
        focus.current = 'list'
        changeModuleScope(`module:${moduleId}`)
        return
      }
      browse.publish()
    }
    if (diagnosticTarget === undefined) handledDiagnostic.current = undefined
    else if (diagnosticKey !== undefined && handledDiagnostic.current !== diagnosticTarget) {
      closeRightEditor()
      if (expanded !== diagnosticKey) { select(diagnosticKey); return }
      handledDiagnostic.current = diagnosticTarget
      focus.current = diagnosticTarget.actionId ? 'action' : 'detail'
    }
    if (!showList) scrollRestored.current = false
    else if (list.current && !scrollRestored.current && entries.length > 0) {
      list.current.scrollTop = browse.rulesScroll ?? 0
      scrollRestored.current = true
    }
    if ((focus.current === 'detail' || focus.current === 'action') && detailHeading.current) {
      if (showList && getComputedStyle(detailHeading.current).visibility === 'hidden') {
        closeList(false)
        return
      }
      selectedButton.current?.scrollIntoView({ block: 'nearest' })
      const selector = focus.current === 'action' ? '[data-node-inspector] [role=heading]' : '[data-rule-id] [data-rule-drawer-trigger]'
      const target = workspace.current?.querySelector<HTMLElement>(selector)
      ;(target?.getClientRects().length ? target : detailHeading.current).focus({ preventScroll: true })
      focus.current = undefined
    } else if (focus.current === 'list' || focus.current === 'row') {
      const row = focus.current === 'row' && selectedButton.current
      if (row) row.scrollIntoView({ block: 'nearest' })
      ;(row || workspaceHeading.current)?.focus({ preventScroll: true })
      focus.current = undefined
    }
  })
  const changeModuleScope = (value: string, ruleKey?: string): void => {
    const nextModule = value.startsWith('module:') ? value.slice('module:'.length) : undefined
    const nextAll = value !== 'active'
    enteringModule.current = ruleKey === undefined ? nextModule : undefined
    if (nextModule !== undefined) {
      if (ruleKey !== undefined) clearFilters()
      else browse.rulesScroll = 0
      closeRightEditor()
      browse.diagnosticTarget = undefined
      browse.diagnosticReturn = undefined
    }
    const leavesRule = expanded !== undefined && nextModule !== undefined && selectedRuleIdentity(expanded)?.[0] !== nextModule
    if (leavesRule || (ruleKey !== undefined && selected?.entry.key !== ruleKey)) saveSelected.current?.()
    if (!showList || ruleKey !== undefined) {
      focus.current = ruleKey === undefined ? 'list' : 'detail'
    }
    browse.moduleFilter = nextModule
    browse.allModules = nextAll
    browse.sidebar = 'rules'
    if (nextModule !== undefined && ruleKey !== undefined) {
      select(configIdentityKey({ moduleId: nextModule, configId: ruleKey }))
    } else if (leavesRule) select(undefined)
    else browse.publish()
  }
  const setSidebar = (next: WorkspaceSidebar): void => {
    if (next === sidebar) return
    browse.sidebar = next
    browse.publish()
  }
  const openList = (): void => {
    saveSelected.current?.()
    closeSettings(false)
    focus.current = 'row'
    setSidebar('rules')
  }
  const closeList = (restoreFocus: boolean): void => {
    setSidebar('hidden')
    if (restoreFocus) nav.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    const heading = settingsHeading.current
    if (!activeSettings || !heading) return
    if (showList && getComputedStyle(heading).visibility === 'hidden') {
      closeList(false)
      return
    }
    heading.focus({ preventScroll: true })
  }, [activeSettings, showList])
  const withPanelFocus = async (run: () => Promise<unknown>): Promise<void> => {
    if (getEnableState().busy || order.busy) return
    const action = document.activeElement
    const actionPanel = document.getElementById(showList ? listPaneId : modulePaneId)
    try { await run() } finally {
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body || !(action instanceof HTMLElement)) return
        const target = action.isConnected && !action.matches(':disabled')
          ? action : actionPanel?.querySelector('input') ?? workspaceHeading.current
        if (target?.getClientRects().length) target.focus({ preventScroll: true })
      })
    }
  }
  const enableFeedback = (enableError !== undefined || enableRefreshFailed || enablePublication?.pending === true) && <div className={css.modulePickerFeedback}>
    {enableError && <p role="alert" className={css.error}>{t('moduleSwitcher.notice.enableFailed', { reason: enableError })}</p>}
    {enableRefreshFailed && <p role="alert" className={css.error} data-overflow-hint="">{t('rules.moduleListRefreshFailed')}</p>}
    {enableRefreshFailed && enablePublication?.pending !== true &&
      <Button icon disabled={modulePending || order.busy}
        aria-label={t('rules.refreshModules')} data-action-hint="" onClick={() => { void withPanelFocus(async () => {
          await retryEnable()
          if (!getEnableState().refreshFailed) store.showNotice('ok', t('rules.moduleListRefreshed'))
        }) }}><IconRefreshOutlineRegular /></Button>}
    <PublicationNotice publication={enablePublication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
      disabled={modulePending || order.busy}
      onRetry={() => { void withPanelFocus(retryEnable) }} />
  </div>
  const failedReads = showList ? feedbackOwners.filter(({ draft }) =>
    draft.retry === 'read' && draft.error && !draft.pending && !draft.remote && !draft.retryCreate
    && !draft.publicationPending && !draft.activationPending && draft.errorCode !== 'shared-alias' && !rulesDirty(draft)) : []
  const messages = failedReads.map(({ moduleId, draft }) => `${draft.error} · ${t('rules.source', { module: moduleId })}`)
  const orderError = order.error
  if (orderError?.kind === 'save') messages.push(orderError.message)
  if (orderError?.kind === 'read' && !failedReads.some(({ draft }) => draft.error === orderError.message)) {
    messages.push(t('moduleOrder.readFailed', { reason: orderError.message }))
  }
  const retryReads = async () => {
    await Promise.all(failedReads.map(({ editor }) => editor.load(true)))
    if (orderError?.kind === 'read' && revisionKey() === revisions) await order.load()
  }
  const refreshExclusivePeers = (id: string, rule: RuleDefinition): void => {
    if (rule.groupScope !== 'cross-module' || !rule.group) return
    const active = new Map(ownersRef.current.map(owner => [owner.moduleId, owner.editor]))
    for (const [peerId, draft] of store.editorDrafts.rules) {
      if (peerId === id || !enabledIds.has(peerId) || !draft.loaded
        || !draft.saved.some(member => member.groupScope === 'cross-module' && member.group === rule.group && member.enabled !== false)) continue
      const editor = active.get(peerId)
      if (editor) void editor.load(true)
      else {
        invalidateRules(draft, 'settings')
        store.publishDrafts(peerId)
      }
    }
  }
  const retryRules = ({ moduleId, draft, editor }: ModuleRuleEditor, activationTarget?: string, run = editor.retry): void => {
    const before = draft.saved
    void run().then(() => {
      if (activationTarget === undefined || draft.saved === before || draft.activationPending !== undefined) return
      const rule = draft.saved.find(rule => rule.id === activationTarget)
      if (rule) refreshExclusivePeers(moduleId, rule)
    })
  }
  const diagnosticsLabel = t(diagnosticTarget && props.onReturnToDiagnostics ? 'diagnostics.return' : 'rules.sidebarDiagnostics')
  const libraryLabel = t(libraryOpen ? 'rules.hideLibrary' : 'rules.showLibrary')
  return <CanvasChoiceContext.Provider value={t}><section className={css.workspaceContainer} aria-label={t('rules.list')}>
    {diagnosticTarget && diagnosticKey === undefined && (diagnosticOwner === undefined || diagnosticOwner.draft.loaded || diagnosticOwner.draft.error) &&
      <p role="status">{t('diagnostics.targetUnavailable')}</p>}
    <HintTooltip delegated><div ref={workspace} className={css.ruleWorkspace} data-rule-open={selected !== undefined || files.length > 0 || undefined} data-list-open={panelOpen || undefined} data-canvas-workspace
      onClick={event => {
        if ((!dismissDrawer.current && !activeSettings) || event.defaultPrevented || !(event.target instanceof Element)) return
        const target = event.target
        if (!event.currentTarget.contains(target) || target.closest('dialog, [role="dialog"], [role="menu"], [popover], [data-rule-node], [data-module-settings-inspector]')
          || !target.closest('button, input, select, textarea, summary, a[href]')) return
        if (!target.closest('[data-rule-drawer], [data-rule-drawer-trigger]')) dismissDrawer.current?.()
        if (!target.closest('[data-open-module-settings]')) closeSettings(false)
      }}>
    <div ref={nav} className={css.moduleScope} data-canvas-obstacle="top" role="group" aria-label={t('rules.sidebar')}>
      <HintTooltip label={enableFeedback ? `${t('rules.sidebarModules')} · ${t('rules.moduleFeedback')}` : t('rules.sidebarModules')}>
        <button type="button" aria-label={t('rules.sidebarModules')} aria-description={enableFeedback ? t('rules.moduleFeedback') : undefined}
          aria-pressed={sidebar === 'modules'} aria-controls={modulePaneId} onClick={() => setSidebar(sidebar === 'modules' ? 'hidden' : 'modules')}>
          <BlocksIcon />{enableFeedback && <span className={css.modulePickerIndicator} aria-hidden="true">!</span>}
        </button>
      </HintTooltip>
      <HintTooltip label={t('rules.sidebarRules')}>
        <button type="button" aria-label={t('rules.sidebarRules')} aria-pressed={showList} aria-controls={listPaneId}
          onClick={event => {
            if (showList) { event.stopPropagation(); closeList(false) }
            else openList()
          }}><ListChecksIcon /></button>
      </HintTooltip>
      <HintTooltip label={libraryLabel}>
        <button type="button" ref={libraryToggle} disabled={!selected?.draft.meta} aria-pressed={libraryOpen && Boolean(selected?.draft.meta)}
          aria-label={libraryLabel}
          aria-controls={selected?.draft.meta ? libraryId : undefined} onClick={() => setSidebar(libraryOpen ? 'hidden' : 'library')}><LibraryBigIcon /></button>
      </HintTooltip>
      <HintTooltip label={t('rules.sidebarHide')}>
        <button type="button" aria-label={t('rules.sidebarHide')} aria-pressed={sidebar === 'hidden'}
          onClick={event => { event.stopPropagation(); setSidebar('hidden') }}><PanelLeftCloseIcon /></button>
      </HintTooltip>
      <HintTooltip label={diagnosticsLabel}>
        <button type="button" aria-label={diagnosticsLabel} aria-pressed={sidebar === 'diagnostics'} aria-controls={diagnosticPaneId} onClick={() => {
          if (diagnosticTarget && props.onReturnToDiagnostics) {
            saveSelected.current?.()
            closeRightEditor()
            props.onReturnToDiagnostics()
          } else setSidebar(sidebar === 'diagnostics' ? 'hidden' : 'diagnostics')
        }}><ActivityIcon /></button>
      </HintTooltip>
    </div>
    <aside id={modulePaneId} className={css.ruleListPane} data-canvas-obstacle="left" hidden={sidebar !== 'modules'} aria-label={t('rules.sidebarModules')}>
      <ModuleBrowser store={store} t={t} open={sidebar === 'modules'} scope={moduleFilter ? `module:${moduleFilter}` : allModules ? 'all' : 'active'}
        onBrowse={(id, key) => changeModuleScope(`module:${id}`, key)} feedback={enableFeedback} />
    </aside>
    <aside id={diagnosticPaneId} className={css.ruleListPane} data-canvas-obstacle="left" hidden={sidebar !== 'diagnostics'} aria-label={t('rules.sidebarDiagnostics')}>
      {sidebar === 'diagnostics' && props.renderDiagnostics?.()}
    </aside>
    <div id={listPaneId} className={css.ruleListPane} data-canvas-obstacle="left" hidden={!showList}>
    <div className={css.ruleListHeader}>
      <h2 ref={workspaceHeading} tabIndex={-1} className={css.workspaceHeading}>
        {moduleFilter ? <button type="button" className={css.moduleFilter} data-overflow-hint=""
          aria-label={t('rules.clearModule', { name: moduleNames.get(moduleFilter) ?? moduleFilter })} onClick={() => changeModuleScope('all')}>
          <span data-hint-text>{moduleNames.get(moduleFilter)}</span><IconCloseFillRegular />
        </button> : t('rules.list')}
      </h2>
      <div className={ui.listStatus}>
        {messages.length > 0 && <div>
          <p role="alert" tabIndex={0} className={css.error} data-hint-on-click="" data-action-hint={messages.join('\n')}>{messages.join(' · ')}</p>
          {(failedReads.length > 0 || orderError?.kind === 'read') &&
            <Button icon data-action-hint="" aria-label={t(failedReads.length ? 'rules.reloadAria' : 'workspace.retry')}
              disabled={modulePending || order.busy || failedReads.some(({ draft }) => draft.busy !== undefined)}
              onClick={() => { void withPanelFocus(retryReads) }}><IconRefreshOutlineRegular /></Button>}
        </div>}
      </div>
      {!empty && !showReturn && view !== 'all' && <Button icon aria-label={t('rules.clearFilters')} data-action-hint="" onClick={resetFilters}><IconClearFilterOutlineRegular /></Button>}
      {!offerTemplate && create.toolbar}
      <Button icon aria-label={t('rules.closePanel', { name: t('rules.list') })}
        onClick={event => { event.stopPropagation(); closeList(true) }}><IconCloseFillRegular /></Button>
    </div>
    <div className={css.ruleFilters}>
      <SearchInput aria-label={t('rules.search')} placeholder={t('rules.search')} value={browse.filter}
        onChange={event => changeFilter(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || !filtered || visibleRows.length !== 1) return
          event.preventDefault()
          openRule(visibleRows[0]!.key)
        }} />
      {showList && <RuleBatchMenu key={JSON.stringify([moduleFilter, allModules, query, view])} t={t} store={store}
        rows={visibleRows} owners={owners} selection={expanded} disabled={modulePending || order.busy} onEdit={props.diagnostics.invalidate} />}
      <MenuSelect compact className={css.ruleLayerFilter} ariaLabel={t('rules.layerFilter')} value={view}
        options={[
          { value: 'all', label: t('rules.all') },
          { value: 'context-activation', label: t('rules.worldBook') },
          ...store.meta.layers.map(value => ({ value, label: translateLabel(t, LAYER_LABEL_KEYS, value) })),
        ]} onChange={props.onViewFilterChange} />
      <div className={ui.segmentedFilter} role="group" aria-label={t('rules.browseScope')}>
        <button type="button" aria-label={t('rules.participatingModules')} data-action-hint="" aria-pressed={!moduleFilter && !allModules} onClick={() => changeModuleScope('active')}>{t('canvas.participating')}</button>
        <button type="button" aria-label={t('rules.allModules')} data-action-hint="" aria-pressed={!moduleFilter && allModules} onClick={() => changeModuleScope('all')}>{t('configs.view.all')}</button>
      </div>
    </div>
    {showReturn && <div className={css.scopeFeedback}>
      <span>{t('rules.outsideFilter')}</span>
      <Button icon data-action-hint="" aria-label={t(created.current === selected.key ? 'rules.showCreated' : 'rules.returnCurrent')} onClick={() => {
        clearFilters()
        created.current = undefined
        if (!enabledIds.has(selected.moduleId)) browse.allModules = true
        focus.current = 'row'
        browse.publish()
      }}><IconLocateOutlineRegular /></Button>
    </div>}
    {showList && feedbackOwners.map(owner => {
      if (failedReads.includes(owner)) return null
      const { moduleId: id, draft, editor } = owner
      const invalid = hasRuleFields(draft)
      const editingId = selected?.draft === draft && draft.fields.get(selected.entry.key + ':id')?.error
      if (!draft.error && !draft.pending && !draft.retryCreate && !draft.remote && !draft.publicationPending && !draft.activationPending && !invalid) return null
      const feedback = ruleFeedback(draft, editor, t)
      return <div key={id}>
        {feedback.action && <div className={css.row}>
          <span>{t('rules.source', { module: id })}</span>
          {feedback.issue && <p role="alert" className={css.error}>{feedback.issue}</p>}
          {feedback.publication && <p role="status">{feedback.publication}</p>}
          {feedback.publication && draft.publicationError && <p role="alert" className={css.error}>{draft.publicationError}</p>}
          {draft.error && draft.error !== feedback.issue && !draft.pending && !draft.remote &&
            <p className={css.error}>{draft.error}</p>}
          <RuleRetryActions t={t} draft={draft} editor={editor} feedback={feedback}
            onRetry={target => retryRules({ moduleId: id, draft, editor }, target)} />
          {(rulesDirty(draft) || draft.remote) && <Button icon data-danger disabled={draft.busy !== undefined}
            aria-label={t('triggers.discard')} data-action-hint="" onClick={() => setDiscard(id)}><IconUndoOutlineRegular /></Button>}
        </div>}
        {invalid && !editingId && <p role="alert" className={css.error}>{t('rules.source', { module: id })} · {t('rules.fieldsPending')}</p>}
      </div>
    })}
    <div role="status" className={ui.visuallyHidden}>{orderFeedback}</div>
    <PublicationNotice publication={order.publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
      disabled={order.busy} onRetry={() => { void order.retryPublication() }} />
    {props.createdHidden && <Button icon aria-label={t('rules.showCreated')} data-action-hint="" onClick={props.onShowCreated}><IconLocateOutlineRegular /></Button>}
    {showList && <ul className={css.ruleList} ref={list} onScroll={event => {
      browse.rulesScroll = event.currentTarget.scrollTop
    }}>
    {entries.map((row, index) => {
        const { entry, moduleId: id, key, draft, editor } = row
        const orderEntry = orderByIdentity.get(row.identity)?.entry
        const pendingWinner = draft.activationPending === entry.value.id && ruleFeedback(draft, editor, t).activationTarget === entry.value.id
        const selectableWinner = enabledIds.has(id) && entry.value.groupScope === 'cross-module'
          && (pendingWinner || entry.value.exclusive === true) && Boolean(entry.value.group)
        let winnerDisabled = readOnly(id) || modulePending || order.busy
        if (selectableWinner && !winnerDisabled) {
          if (pendingWinner) winnerDisabled = draft.busy !== undefined
          else {
            if (!winnerBlocks.has(id)) winnerBlocks.set(id, winnerBlocked(draft))
            winnerDisabled = winnerBlocks.get(id)!
          }
        }
        const name = entry.value.name || entry.value.id
        const unsaved = pendingKeys.get(id)?.has(entry.key)
        const state = t(unsaved ? 'rules.dirtyShort' : entry.value.enabled === false ? 'rules.rowDisabled' : 'rules.rowEnabled')
        const startsGroup = entries[index - 1]?.moduleId !== id
        const endsGroup = entries[index + 1]?.moduleId !== id
        const moduleName = moduleNames.get(id) ?? id
        const sources = ruleNames.get(name)!
        const heading = startsGroup && !moduleFilter && (!endsGroup || name !== moduleName || sources.size > 1)
        const ruleId = sources.get(id)! > 1 ? entry.value.id : undefined
        const label = ruleId ? `${name} · ${ruleId}` : name
        return <li key={key} data-module-id={id} data-group-start={startsGroup || undefined} data-group-end={endsGroup || undefined}>
          {heading && <div className={css.groupHeading}>{moduleName}</div>}
          <div className={css.ruleRow}>
            <button type="button" data-overflow-hint={label} aria-label={`${t('rules.editNamed', { name: label })} · ${id} · ${state}`} className={css.ruleChoice} ref={selected?.key === key ? selectedButton : undefined} aria-current={selected?.key === key || undefined}
              onClick={() => openRule(key)}>
              <span className={css.ruleTitle}>
                <strong data-hint-text>{name}</strong>
                {ruleId && <span className={css.ruleDisambiguator} data-hint-text>{ruleId}</span>}
              </span>
              <small data-enabled={!unsaved && entry.value.enabled !== false} data-unsaved={unsaved || undefined}>
                {t(unsaved ? 'rules.dirtyShort' : entry.value.enabled === false ? 'rules.moduleDisabled' : 'moduleSwitcher.enabled')}
              </small>
            </button>
            {showList && selectableWinner && <button type="button" className={css.ruleWinner}
              disabled={winnerDisabled}
              aria-label={t(pendingWinner ? 'rules.resumeWinner' : 'rules.selectWinner', { id: entry.value.id })}
              data-action-hint=""
              onClick={event => {
                event.stopPropagation()
                const module = store.meta.modules?.find(item => item.id === id)
                if (module?.enabled !== true || module.facts?.editable !== true
                  || getEnableState().busy || order.busy) return
                if (pendingWinner) {
                  if (draft.busy === undefined && draft.activationPending === entry.value.id
                    && ruleFeedback(draft, editor, t).activationTarget === entry.value.id) retryRules({ moduleId: id, draft, editor }, entry.value.id)
                } else if (!winnerBlocked(draft)) {
                  const rule = entry.value
                  if (rule.enabled === false) editor.patch(entry.key, { ...rule, enabled: true })
                  retryRules({ moduleId: id, draft, editor }, rule.id, () => editor.submit({ activateRuleId: rule.id }))
                }
              }}>{pendingWinner ? <IconRefreshOutlineRegular /> : <IconCheckOutlineRegular />}</button>}
            {showList && moveButtons(row.identity, orderEntry, `${id} / ${name}`)}
          </div>
        </li>
      })}
    </ul>}
    {empty && !showReturn && <div className={css.scopeFeedback}>
      <span>{t(noActive ? 'rules.noActive' : filtered ? 'rules.noMatch' : 'rules.noRules')}</span>
      {noActive ? <Button variant="outline" onClick={() => {
        clearFilters()
        changeModuleScope('all')
      }}>{t('rules.viewAll')}</Button>
        : filtered ? <Button icon aria-label={t('rules.clearFilters')} data-action-hint="" onClick={resetFilters}><IconClearFilterOutlineRegular /></Button>
          : create.toolbar}
    </div>}
    {props.beforeCards}
    {moduleSettings.length > 0 && <section className={css.settingsGroup}>
      <h3 className={css.groupHeading}>{t('rules.settings')}</h3>
      <ul className={css.moduleSettingsList}>
        {moduleSettings.flatMap(item => item.layers.map(layer => <li key={configIdentityKey({ moduleId: item.moduleId, configId: layer })}>
          <button className={css.ruleChoice} type="button" data-open-module-settings data-overflow-hint=""
            aria-current={activeSettings?.moduleId === item.moduleId && activeSettings.layer === layer || undefined}
            onClick={event => {
              closeInstruction(false)
              dismissDrawer.current?.()
              settingsTrigger.current = event.currentTarget
              setSettingsSelection({ moduleId: item.moduleId, layer, owner: store.editorDrafts })
            }}>
            <strong data-hint-text>{item.name}</strong><small>{translateLabel(t, LAYER_LABEL_KEYS, layer)}</small>
          </button>
        </li>))}
      </ul>
    </section>}
    </div>
    {!selected && files.length > 0 && <div className={css.ruleDetail}>
      <InstructionCanvas t={t} files={files} activeId={activeFileId} onSelect={openInstruction} onPaneClick={closeRightEditor} />
      {fileInspector}
    </div>}
    {!selected && files.length === 0 && !panelOpen && <div className={css.emptyCanvas}
      onClick={event => { if (event.target === event.currentTarget) closeSettings(false) }}>
      <h2>{t('rules.noOpenRule')}</h2>
      <Button icon data-action-hint="" aria-label={t('rules.list')} aria-controls={listPaneId} onClick={openList}><ListChecksIcon /></Button>
    </div>}
    {selected && <div className={css.ruleDetail}>
      <h2 ref={detailHeading} tabIndex={-1} className={css.canvasAccessibleHeading}>{selected.moduleId} / {selected.entry.value.id}</h2>
      <RuleCard key={selected.key} t={t} entry={selected.entry} draft={selected.draft} editor={selected.editor} meta={store.meta} source={selected.moduleId} moduleId={selected.moduleId} disabled={readOnly(selected.moduleId)}
        dismissDrawer={dismissDrawer} instructionFiles={files} activeInstructionId={activeFileId} onSelectInstruction={openInstruction}
        onCloseInstruction={closeRightEditor} hideNodeInspector={activeSettings !== undefined}
        moduleName={moduleNames.get(selected.moduleId) ?? selected.moduleId}
        sameNameInModule={(selectedSources?.get(selected.moduleId) ?? 0) > 1}
        sameNameAcrossModules={(selectedSources?.size ?? 0) > 1}
        moduleEnabled={enabledIds.has(selected.moduleId)}
        onDuplicate={() => duplicate(selected, selected.entry.value)} leaveSave={saveSelected} nodeBrowse={browse.ruleNodes} canvasBrowse={browse.ruleCanvas} onBrowseChange={browse.publish}
        libraryOpen={libraryOpen} libraryId={libraryId} onCloseLibrary={() => {
          setSidebar('hidden')
          libraryToggle.current?.focus({ preventScroll: true })
        }}
        onCanvasInteract={closeRightEditor}
        diagnosticFocusToken={diagnosticKey === selected.key ? diagnosticTarget : undefined}
        diagnosticActionId={diagnosticKey === selected.key ? diagnosticTarget?.actionId : undefined}
        diagnostics={props.diagnostics} sessionId={props.sessionId}
        onActivate={() => refreshExclusivePeers(selected.moduleId, selected.entry.value)}
        onRetry={activationTarget => retryRules(selected, activationTarget)}
        expandedRows={store.editorDrafts.expanded}
        renderSettings={selected.entry.value.layer !== undefined && props.hasLayerSettings?.(selected.entry.value.layer, selected.moduleId) && props.renderLayerSettings ? (rule, module) => props.renderLayerSettings!(rule.layer!, { id: rule.id, layer: rule.layer }, module, create.openToolsForModule) : undefined} />
      {fileInspector}
    </div>}
    {activeSettings && settingsModule && <aside key={configIdentityKey({ moduleId: activeSettings.moduleId, configId: activeSettings.layer })}
      className={css.moduleSettingsInspector} data-canvas-obstacle="right" data-module-settings-inspector={settingsModule.id} data-layer-settings={activeSettings.layer}
      aria-labelledby={settingsTitleId} onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
          || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        closeSettings(true)
      }}>
      <header className={css.inspectorHeading}>
        <div>
          <h2 id={settingsTitleId} ref={settingsHeading} tabIndex={-1} data-overflow-hint="">
            <span data-hint-text>{settingsModule.name || settingsModule.id}</span>
          </h2>
          <small>{translateLabel(t, LAYER_LABEL_KEYS, activeSettings.layer)}</small>
        </div>
        <Button icon data-action-hint={activeSettings.layer === 'tool-pipeline' ? '' : undefined}
          aria-label={t('rules.closePanel', { name: t('form.navigation.settings') })} onClick={() => closeSettings(true)}><IconCloseFillRegular /></Button>
      </header>
      <div className={css.inspectorBody}>{props.renderModuleSettings?.(settingsModule.id, activeSettings.layer, create.openToolsForModule)}</div>
    </aside>}
    </div></HintTooltip>
    {create.dialogs}
    {discard && <ConfirmDialog title={t('triggers.discard')} description={t('triggers.discardHint')} confirmLabel={t('triggers.discard')} cancelLabel={t('triggers.cancel')} onCancel={() => setDiscard(undefined)} onConfirm={() => { owners.find(owner => owner.moduleId === discard)?.editor.discard(); setDiscard(undefined) }} />}
  </section></CanvasChoiceContext.Provider>
}
