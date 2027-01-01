import { useEffect, useRef, useState, type ReactNode } from 'react'
import { byLegacy } from '../../../../shared/capabilities/catalog.ts'
import { isModuleSettingsCard, LAYER_ASSET_SECTIONS, layerCards as cardsOfLayer, toolSettingsDeclared, type LayerCardView } from '../../../data/layer-cards.ts'
import type { PromptConfigDraft } from '../../../prompt-tool-types.ts'
import type { DraftsPort, HostApiPort, ModuleActionsPort, ModuleFactsPort, NoticePort, ParamsPort, VariablesPort } from '../../../data/store-ports.ts'
import { canEditModule, moduleDeclares } from '../../../data/module-subject.ts'
import { capabilityLabel, type PromptToolLocaleKey, type PromptToolTranslate } from '../../../locales.ts'
import { ConfirmDialog } from '../../../ui/ConfirmDialog.tsx'
import { Button } from '../../../ui/Button.tsx'
import { IconAddOutlineRegular, IconTrashOutlineRegular } from '../../../ui/icons.tsx'
import { EngineParamField, EngineParamFields, editorGroupSearchText } from '../../../features/modules/EngineParamFields.tsx'
import { ModuleCapabilityCreateMenu } from '../../../features/modules/EngineModuleList.tsx'
import { CurrentSessionModel } from '../../../features/models/CurrentSessionModel.tsx'
import { TemplateVariablesModuleCard } from '../../../features/prompts/PromptConfigsEditor.tsx'
import { CustomToolsCard } from '../../../features/tools/CustomToolsCard.tsx'
import css from './layer-settings.module.css'

const CARD_LABEL_KEYS: Record<string, PromptToolLocaleKey> = {
  'variables': 'variables.title',
  'custom-tools': 'customTools.aria',
  'main-model': 'modules.group.main-model',
  'tool-config-engine': 'modules.group.tool-config-engine',
  'present-as': 'modules.group.present-as',
  'instruction-hint': 'modules.group.instruction-hint',
  'tool-git-bash': 'modules.group.tool-git-bash',
}

type CapabilityRowStore = ModuleFactsPort & ModuleActionsPort

type PanelStore = ModuleFactsPort & DraftsPort & ParamsPort & VariablesPort
  & ModuleActionsPort & NoticePort & HostApiPort


function LayerCapabilityRow(props: { store: CapabilityRowStore; t: PromptToolTranslate; moduleId: string; capabilityId: string }): ReactNode {
  const { store, t, moduleId, capabilityId } = props
  const [confirming, setConfirming] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const editable = canEditModule(store.meta.modules, moduleId)
  const removeTitle = t('modules.layer.removeTitle', { id: capabilityId })
  return (
    <li className={css.capabilityRow} data-layer-capability={capabilityId} data-action-hint={capabilityId} tabIndex={0}>
      <span>{capabilityLabel(capabilityId, t)}</span>
      {editable && <Button icon ref={buttonRef} data-danger aria-label={removeTitle} data-action-hint={t('modules.layer.remove')}
        onClick={() => setConfirming(true)}><IconTrashOutlineRegular /></Button>}
      {confirming && (
        <ConfirmDialog
          title={removeTitle}
          description={t('modules.layer.removeDesc')}
          confirmLabel={t('toolEditor.confirmRemove')}
          cancelLabel={t('toolEditor.cancel')}
          failureMessage={t('card.operationFailed')}
          returnFocusRef={buttonRef}
          onConfirm={async () => {
            const result = await store.removeModuleCapability(moduleId, capabilityId)
            if (!result.ok) throw new Error(t('card.operationFailed'))
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </li>
  )
}

function layerCardSearchText(id: string, t: PromptToolTranslate): string {
  const label = CARD_LABEL_KEYS[id]
  return [editorGroupSearchText(id, t), byLegacy.get(id)?.use, capabilityLabel(id, t), label === undefined ? '' : t(label),
    id === 'variables' ? [t('variables.globalTitle'), t('variables.group'), 'variableGroup'].join(' ') : ''].join(' ').toLowerCase()
}

function LayerSettingsContent(props: {
  store: PanelStore
  t: PromptToolTranslate
  layer: string
  moduleId: string
  configId: string
  onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void
  keyword?: string
  moduleSettings?: { toolsDeclared: boolean }
}): ReactNode {
  const { store, t, layer, moduleId, moduleSettings } = props
  const toolPipeline = layer === 'tool-pipeline'
  const [creating, setCreating] = useState<readonly string[]>([])
  const allCards = cardsOfLayer(store.meta.modules, layer, moduleId)
  const cards = moduleSettings === undefined ? allCards : allCards.filter((card) => isModuleSettingsCard(card, moduleSettings.toolsDeclared))
  const missing = cards.filter(card => card.kind === 'missingCapability').map(card => card.id)
  const params = cards.filter((card) => card.kind === 'param').map((card) => card.id)
  const capabilities = cards.filter(card => {
    if (card.kind !== 'catalogCapability') return card.kind === 'capability'
    return !params.includes(card.id) || (card.id !== 'tool-git-bash' && card.id !== 'present-as')
  })
  const assets = cards.filter(card => card.kind === 'asset' || (card.kind === 'add' && creating.includes(card.id)))
  const pendingAdds = cards.filter(card => card.kind === 'add' && !creating.includes(card.id)).map(card => card.id)
  const instanceId = `layer-${moduleId}-${layer}-${props.configId}`
  const canEdit = canEditModule(store.meta.modules, moduleId)
  const toolsUndeclared = moduleDeclares(store.meta.modules, moduleId, 'customTools') === false
  const keyword = (props.keyword ?? '').trim().toLowerCase()
  const matches = (id: string): boolean => layerCardSearchText(id, t).includes(keyword)
  const variables = assets.some(card => card.id === 'variables') ? store.moduleVariables(moduleId) : undefined
  const variableScope = variables && matches('variables') ? variables.scope : undefined
  const wantsParams = params.some(matches)
  const { openParams, openModuleVariables } = store
  useEffect(() => {
    if (wantsParams) return openParams(moduleId)
  }, [openParams, moduleId, wantsParams])
  useEffect(() => {
    if (variableScope) return openModuleVariables(moduleId, variableScope)
  }, [openModuleVariables, moduleId, variableScope])
  if (params.length === 0 && capabilities.length === 0 && assets.length === 0 && pendingAdds.length === 0) return null
  const afterDeclared = (): void => { void store.load({ silent: true }) }
  const capabilityList = capabilities.some(card => matches(card.id)) && (
    <section className={css.group} data-layer-capabilities={layer} aria-label={t('modules.layer.assembled')}>
      <h4 className={css.groupTitle}>{t(toolPipeline ? 'modules.layer.declaredTools' : 'modules.layer.assembled')}</h4>
      <ul className={css.capabilities}>{capabilities.filter(card => matches(card.id)).map(({ id, kind }) => {
        if (kind !== 'catalogCapability') return <LayerCapabilityRow key={id} store={store} t={t} moduleId={moduleId} capabilityId={id} />
        const definition = byLegacy.get(id)
        return <li key={id} className={css.capabilityRow} data-layer-capability={id}
          tabIndex={definition ? 0 : undefined} data-action-hint={definition?.use}>
          {capabilityLabel(id, t)}
        </li>
      })}</ul>
    </section>
  )
  return (
    <div className={css.settings} data-layer-settings-content={layer}>
      {moduleSettings === undefined && canEdit && <div className={css.actions}>
        <ModuleCapabilityCreateMenu store={store} t={t} layer={layer} moduleId={moduleId} capabilities={missing} />
      </div>}
      {pendingAdds.map(id => {
        const name = t(CARD_LABEL_KEYS[id] ?? 'modules.layer.asset')
        const label = t('declare.add', { name })
        const hint = t('declare.createHint')
        return <section key={id} className={css.asset} data-layer-asset-add={id} aria-label={name} data-hint-below>
          <h4 className={css.groupTitle}>
            <Button data-hint-on-click="" data-action-hint={hint}>{name}</Button>
          </h4>
          <Button icon data-action-hint={`${label}\n${hint}`} disabled={!canEdit}
            data-declare-section={LAYER_ASSET_SECTIONS[id]?.[0] ?? id}
            aria-label={`${label} · ${t('rules.source', { module: moduleId })}`}
            onClick={() => setCreating(current => [...current, id])}>
            <IconAddOutlineRegular />
          </Button>
        </section>
      })}
      {toolPipeline && capabilityList}
      {wantsParams && !toolPipeline && <h3 className={css.paramsTitle}>{t('modules.params')}</h3>}
      {params.map((card) => (
        <section key={card} hidden={!matches(card)} className={css.group} data-layer-param-group={card} tabIndex={-1}
          aria-label={t(CARD_LABEL_KEYS[card] ?? 'modules.group.other')}>
          {!toolPipeline &&
            <h4 className={css.groupTitle}>{t(CARD_LABEL_KEYS[card] ?? 'modules.group.other')}</h4>}
          <div className={css.paramFields} data-layer-param-fields={card}>
            <EngineParamFields store={store} moduleId={moduleId} card={card} t={t} instanceId={`${instanceId}-${card}`} />
          </div>
        </section>
      ))}
      {!toolPipeline && capabilityList}
      {assets.map(({ id, kind }) => (
        <section key={id} hidden={!matches(id)} className={css.asset} data-layer-asset={id} aria-label={t(id === 'variables' && variableScope === 'global' ? 'variables.globalTitle' : CARD_LABEL_KEYS[id] ?? 'modules.layer.asset')}>
          {id === 'variables' && variables !== undefined && (
            <TemplateVariablesModuleCard
              key={moduleId}
              t={t}
              variables={variables}
              discardVariables={() => store.discardModuleVariables(moduleId, variables.scope)}
              onScopeChange={scope => store.setModuleVariablesScope(moduleId, scope)}
              setTemplateVariables={value => store.setModuleVariables(moduleId, value)}
              setVariableSettings={patch => store.setModuleVariableSettings(moduleId, patch)}
              saveTemplateVariables={async action => {
                const saved = await store.saveModuleVariables(moduleId, action)
                const removedGroup = variables.scope === 'module' && !variables.variableGroup.trim()
                  && moduleDeclares(store.meta.modules, moduleId, 'variableGroup')
                if (saved && (kind === 'add' || removedGroup)) afterDeclared()
                return saved
              }}
              retryPublication={() => store.retryModuleVariablesPublication(moduleId)}
              disabled={!canEdit}
            />
          )}
          {id === 'main-model' && <CurrentSessionModel store={store} t={t} />}
          {id === 'custom-tools' && (
            <CustomToolsCard key={moduleId} moduleId={moduleId} t={t} onNotice={store.showNotice}
              store={store} visible={matches(id)} disabled={!canEdit}
              onChooseTemplate={anchor => props.onChooseToolTemplate(moduleId, anchor)}
              undeclared={toolsUndeclared} onDeclared={toolsUndeclared ? afterDeclared : undefined} />
          )}
        </section>
      ))}
    </div>
  )
}

interface InjectionPointSlots {
  renderLayerSettings: (layer: string, config: PromptConfigDraft, moduleId: string, onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void) => ReactNode
  hasLayerSettings: (layer: string, moduleId: string) => boolean
  renderInstructionSettings?: (config: PromptConfigDraft) => ReactNode
  layerCards: (layer: string, moduleId: string) => readonly LayerCardView[]
  renderModuleSettings: (moduleId: string, layer: string, onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void) => ReactNode
}

interface InjectionPointSlotsInput {
  store: PanelStore
  t: PromptToolTranslate
  keyword?: string
}

export function injectionPointSlots(input: InjectionPointSlotsInput): InjectionPointSlots {
  const { store, t } = input
  return {
    renderLayerSettings: (layer: string, config: PromptConfigDraft, moduleId: string, onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void) => (
      <LayerSettingsContent
        key={`${moduleId}:${config.id}`}
        store={store}
        t={t}
        layer={layer}
        moduleId={moduleId}
        configId={config.id}
        onChooseToolTemplate={onChooseToolTemplate}
        keyword={input.keyword}
      />
    ),
    renderModuleSettings: (moduleId, layer, onChooseToolTemplate) => {
      const module = store.meta.modules?.find(item => item.id === moduleId)
      if (!module?.enabled || module.broken !== undefined || module.renderable === false) return null
      const query = (input.keyword ?? '').trim().toLowerCase()
      const matchesModule = `${module.name ?? ''} ${moduleId}`.toLowerCase().includes(query)
      return <LayerSettingsContent key={moduleId} store={store} t={t} layer={layer} moduleId={moduleId} configId={`module-${layer}`}
        keyword={matchesModule ? '' : input.keyword}
        moduleSettings={{ toolsDeclared: toolSettingsDeclared(module) }} onChooseToolTemplate={onChooseToolTemplate} />
    },
    hasLayerSettings: (layer: string, moduleId: string) => cardsOfLayer(store.meta.modules, layer, moduleId)
      .some((card) => card.kind !== 'missingCapability'),
    renderInstructionSettings: (config: PromptConfigDraft) => (
      <EngineParamField store={store} param="instructionHint" t={t} instanceId={`instruction-${config.id}`} global />
    ),
    layerCards: (layer: string, moduleId: string) => cardsOfLayer(store.meta.modules, layer, moduleId)
      .filter((card) => (card.kind !== 'add' || card.id === 'variables') && card.kind !== 'missingCapability')
      .map((card) => ({ ...card, searchText: layerCardSearchText(card.id, t) })),
  }
}
