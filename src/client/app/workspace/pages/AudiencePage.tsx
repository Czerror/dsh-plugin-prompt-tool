import { memo, useCallback, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { DraftsPort, HostApiPort, InstructionFilesPort, ModelsPort, ModuleActionsPort, ModuleFactsPort, NoticePort, ParamsPort, RuleEditingPort, VariablesPort } from '../../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../../locales.ts'
import { moduleCapability } from '../../../../shared/engine-capabilities.ts'
import { INSERTION_LAYERS, LAYER_LABEL_KEYS, translateLabel } from '../../../features/prompts/prompt-config-policy.ts'
import { RulesWorkspace } from '../../../features/prompts/RulesWorkspace.tsx'
import { injectionPointSlots } from './InjectionPointsPanel.tsx'
import ui from '../../../ui/controls.module.css'
import type { ConfigPageBrowse } from '../workspace-browse-state.ts'

type AudienceStore = ModuleFactsPort & DraftsPort & ParamsPort & VariablesPort & RuleEditingPort
  & InstructionFilesPort & ModuleActionsPort & NoticePort & ModelsPort & HostApiPort

const subscribeEmpty = () => () => {}
const emptyRevision = () => 0

export const AudiencePage = memo(function AudiencePage(props: {
  store: AudienceStore
  t: PromptToolTranslate; browse?: ConfigPageBrowse; renderDiagnostics?: () => ReactNode
  onRuleEdit?: () => void; onReturnToDiagnostics?: () => void
}): ReactNode {
  const { store, t } = props
  useSyncExternalStore(props.browse?.subscribe ?? subscribeEmpty, props.browse?.revision ?? emptyRevision, props.browse?.revision ?? emptyRevision)
  const [localViewFilter, setViewFilter] = useState('all')
  const viewFilter = props.browse?.viewFilter ?? localViewFilter
  const changeViewFilter = useCallback((value: string) => {
    if (props.browse !== undefined) { props.browse.viewFilter = value; props.browse.publish() }
    else setViewFilter(value)
  }, [props.browse])
  const [localKeyword, setKeyword] = useState('')
  const keyword = props.browse?.filter ?? localKeyword
  const [focusCapability, setFocusCapability] = useState<{ id: string; token: number; layer?: string }>()
  const [createdHidden, setCreatedHidden] = useState(false)
  const revealCapability = useCallback((id: string) => {
    setCreatedHidden(viewFilter !== 'all')
    const layer = moduleCapability(id)?.displayLayer
    setFocusCapability((current) => ({ id, layer, token: (current?.token ?? 0) + 1 }))
  }, [viewFilter])
  const layers = injectionPointSlots({
    store,
    t,
    viewFilter,
    keyword,
    focusCapability,
    onCreated: revealCapability,
  })
  const createItems = INSERTION_LAYERS.map((layer) => ({ id: `tpl:${layer}`, label: t('main.addTemplate', { layer: translateLabel(t, LAYER_LABEL_KEYS, layer) }) }))
  return (
    <section className={ui.section} aria-label={t('rules.ruleEditor')}>
      <RulesWorkspace
        store={store}
        t={t}
        browse={props.browse}
        onRuleEdit={props.onRuleEdit}
        onReturnToDiagnostics={props.onReturnToDiagnostics}
        renderDiagnostics={props.renderDiagnostics}
        createdHidden={createdHidden}
        onShowCreated={() => { changeViewFilter('all'); setCreatedHidden(false) }}
        viewFilter={viewFilter}
        onViewFilterChange={changeViewFilter}
        keyword={keyword}
        onKeywordChange={setKeyword}
        renderLayerSettings={layers.renderLayerSettings}
        renderInstructionSettings={layers.renderInstructionSettings}
        hasLayerSettings={layers.hasLayerSettings}
        layerCards={layers.layerCards}
        renderModuleSettings={layers.renderModuleSettings}
        beforeCards={layers.beforeCards}
        createItems={createItems}
      />
    </section>
  )
})
