import { memo, useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { DraftsPort, HostApiPort, InstructionFilesPort, ModelsPort, ModuleActionsPort, ModuleFactsPort, NoticePort, ParamsPort, RuleEditingPort, VariablesPort } from '../../../data/store-ports.ts'
import type { RuleDiagnosticsSession } from '../../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../../locales.ts'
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
  const { filter } = browse
  const changeViewFilter = useCallback((value: string) => {
    browse.viewFilter = value
    browse.publish()
  }, [browse])
  const layers = useMemo(() => injectionPointSlots({ store, t, keyword: filter }), [store, t, filter])
  return (
    <section className={ui.section} aria-label={t('rules.ruleEditor')}>
      <RulesWorkspace
        store={store}
        t={t}
        browse={browse}
        diagnostics={props.diagnostics} sessionId={props.sessionId}
        onReturnToDiagnostics={props.onReturnToDiagnostics}
        renderDiagnostics={props.renderDiagnostics}
        onViewFilterChange={changeViewFilter}
        renderLayerSettings={layers.renderLayerSettings}
        renderInstructionSettings={layers.renderInstructionSettings}
        hasLayerSettings={layers.hasLayerSettings}
        layerCards={layers.layerCards}
        renderModuleSettings={layers.renderModuleSettings}
      />
    </section>
  )
})
