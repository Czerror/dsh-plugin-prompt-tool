import { memo, useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { DraftsPort, HostApiPort, InstructionFilesPort, ModelsPort, ModuleActionsPort, ModuleFactsPort, NoticePort, ParamsPort, RuleEditingPort, VariablesPort } from '../../../data/store-ports.ts'
import type { RuleDiagnosticsSession } from '../../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../../locales.ts'
import { moduleCapability } from '../../../../shared/capabilities/module-configuration.ts'
import { RulesWorkspace } from '../../../features/prompts/RulesWorkspace.tsx'
import { injectionPointSlots } from './InjectionPointsPanel.tsx'
import ui from '../../../ui/controls.module.css'
import type { ConfigPageBrowse } from '../workspace-browse-state.ts'

type AudienceStore = ModuleFactsPort & DraftsPort & ParamsPort & VariablesPort & RuleEditingPort
  & InstructionFilesPort & ModuleActionsPort & NoticePort & ModelsPort & HostApiPort

export const AudiencePage = memo(function AudiencePage(props: {
  store: AudienceStore
  t: PromptToolTranslate; browse: ConfigPageBrowse; renderDiagnostics?: () => ReactNode
  diagnostics: RuleDiagnosticsSession; sessionId?: string; onReturnToDiagnostics?: () => void
}): ReactNode {
  const { store, t, browse } = props
  useSyncExternalStore(browse.subscribe, browse.revision, browse.revision)
  const { filter, viewFilter } = browse
  const changeViewFilter = useCallback((value: string) => {
    browse.viewFilter = value
    browse.publish()
  }, [browse])
  const [focusCapability, setFocusCapability] = useState<{ id: string; token: number; layer?: string }>()
  const [createdHidden, setCreatedHidden] = useState(false)
  const revealCapability = useCallback((id: string) => {
    setCreatedHidden(viewFilter !== 'all')
    const layer = moduleCapability(id)?.displayLayer
    setFocusCapability((current) => ({ id, layer, token: (current?.token ?? 0) + 1 }))
  }, [viewFilter])
  const layers = useMemo(() => injectionPointSlots({
    store,
    t,
    keyword: filter,
    focusCapability,
    onCreated: revealCapability,
  }), [store, t, filter, focusCapability, revealCapability])
  return (
    <section className={ui.section} aria-label={t('rules.ruleEditor')}>
      <RulesWorkspace
        store={store}
        t={t}
        browse={browse}
        diagnostics={props.diagnostics} sessionId={props.sessionId}
        onReturnToDiagnostics={props.onReturnToDiagnostics}
        renderDiagnostics={props.renderDiagnostics}
        createdHidden={createdHidden}
        onShowCreated={() => { changeViewFilter('all'); setCreatedHidden(false) }}
        onViewFilterChange={changeViewFilter}
        renderLayerSettings={layers.renderLayerSettings}
        renderInstructionSettings={layers.renderInstructionSettings}
        hasLayerSettings={layers.hasLayerSettings}
        layerCards={layers.layerCards}
        renderModuleSettings={layers.renderModuleSettings}
        beforeCards={layers.beforeCards}
      />
    </section>
  )
})
