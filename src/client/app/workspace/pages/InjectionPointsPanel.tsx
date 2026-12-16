import { useEffect, useRef, useState, type ReactNode } from 'react'
import { byLegacy } from '../../../../shared/capabilities/catalog.ts'
import { isModuleSettingsCard, LAYER_ASSET_SECTIONS, layerCards as cardsOfLayer, toolSettingsDeclared, type LayerCardView } from '../../../data/layer-cards.ts'
import type { PromptConfigDraft } from '../../../prompt-tool-types.ts'
import type { DraftsPort, HostApiPort, ModelsPort, ModuleActionsPort, ModuleFactsPort, NoticePort, ParamsPort, VariablesPort } from '../../../data/store-ports.ts'
import { canEditModule, moduleDeclares } from '../../../data/module-subject.ts'
import { capabilityLabel, type PromptToolLocaleKey, type PromptToolTranslate } from '../../../locales.ts'
import { ConfirmDialog } from '../../../ui/ConfirmDialog.tsx'
import { Button } from '../../../ui/Button.tsx'
import { IconTrashOutlineRegular } from '../../../ui/icons.tsx'
import { PublicationNotice } from '../../../ui/PublicationNotice.tsx'
import { EngineParamField, EngineParamFields, editorGroupSearchText } from '../../../features/modules/EngineParamFields.tsx'
import { ModuleCapabilityCreateMenu } from '../../../features/modules/EngineModuleList.tsx'
import { CurrentSessionModel } from '../../../features/models/CurrentSessionModel.tsx'
import { TemplateVariablesModuleCard } from '../../../features/prompts/PromptConfigsEditor.tsx'
import { CustomToolsCard } from '../../../features/tools/CustomToolsCard.tsx'
import { cssEscapeId, scrollToCreatedCard } from '../../../ui/reveal-card.ts'
import styles from '../../../ui/controls.module.css'
import css from './layer-settings.module.css'

const CARD_LABEL_KEYS: Record<string, PromptToolLocaleKey> = {
  'variables': 'variables.title',
  'custom-tools': 'customTools.aria',
  'prompt-defaults': 'modules.group.prompt-defaults',
  'main-model': 'modules.group.main-model',
  'subagent-model': 'modules.group.subagent-model',
  'str-replace-editor': 'modules.group.str-replace-editor',
  'tool-config-engine': 'modules.group.tool-config-engine',
  'present-as': 'modules.group.present-as',
  'instruction-hint': 'modules.group.instruction-hint',
  'tool-git-bash': 'modules.group.tool-git-bash',
}

type CapabilityRowStore = ModuleFactsPort & ModuleActionsPort

type PanelStore = ModuleFactsPort & DraftsPort & ParamsPort & VariablesPort
  & ModuleActionsPort & NoticePort & ModelsPort & HostApiPort


function LayerCapabilityRow(props: { store: CapabilityRowStore; t: PromptToolTranslate; moduleId: string; capabilityId: string; compact: boolean }): ReactNode {
  const { store, t, moduleId, capabilityId, compact } = props
  const [confirming, setConfirming] = useState(false)
  const [publication, setPublication] = useState<{ pending: boolean; error?: string }>()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const editable = canEditModule(store.fields, store.meta.modules, moduleId)
  const remove = {
    ref: buttonRef,
    'aria-label': t('modules.layer.removeTitle', { id: capabilityId }),
    onClick: () => setConfirming(true),
  }
  return (
    <li className={css.capabilityRow} data-layer-capability={capabilityId} data-action-hint={capabilityId} tabIndex={0}>
      <span>{capabilityLabel(capabilityId, t)}</span>
      {editable && (compact
        ? <Button {...remove} icon data-danger data-action-hint=""><IconTrashOutlineRegular /></Button>
        : <Button {...remove} variant="outline" size="md" data-danger>{t('modules.layer.remove')}</Button>)}
      <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        onRetry={() => { void store.retryModuleCapability(moduleId).then((result) => setPublication(result.publication)) }} />
      {confirming && (
        <ConfirmDialog
          title={t('modules.layer.removeTitle', { id: capabilityId })}
          description={t('modules.layer.removeDesc')}
          confirmLabel={t('toolEditor.confirmRemove')}
          cancelLabel={t('toolEditor.cancel')}
          failureMessage={t('card.operationFailed')}
          returnFocusRef={buttonRef}
          onConfirm={async () => {
            const result = await store.removeModuleCapability(moduleId, capabilityId)
            if (!result.ok) throw new Error(t('card.operationFailed'))
            setPublication(result.publication)
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </li>
  )
}

function layerCardSearchText(id: string, t: PromptToolTranslate): string {
  const label = CARD_LABEL_KEYS[id]
  return [editorGroupSearchText(id, t), byLegacy.get(id)?.use, capabilityLabel(id, t), label === undefined ? '' : t(label)].join(' ').toLowerCase()
}

function LayerSettingsContent(props: {
  store: PanelStore
  t: PromptToolTranslate
  layer: string
  moduleId?: string
  configId?: string
  excludeCapabilities?: readonly string[]
  toolEditor?: ReactNode
  onChooseToolTemplate?: (moduleId: string, anchor: HTMLButtonElement) => void
  onCreated?: (capabilityId: string) => void
  keyword?: string
  creatingSections?: readonly string[]
  audience?: 'main' | 'subagent'
  moduleSettings?: { toolsDeclared: boolean }
}): ReactNode {
  const { store, t, layer } = props
  const toolPipeline = layer === 'tool-pipeline'
  const moduleId = props.moduleId
  const excluded = props.excludeCapabilities ?? []
  const [creating, setCreating] = useState<readonly string[]>(() => (props.creatingSections ?? []).map(id => `${String(moduleId)}:${id}`))
  const creatingKey = (id: string): string => `${String(moduleId)}:${id}`
  const creatingSection = (id: string): boolean => creating.includes(creatingKey(id))
  const sectionsOf = (id: string): readonly string[] | undefined => LAYER_ASSET_SECTIONS[id]
  const undeclaredNow = (id: string): boolean => {
    if (moduleId === undefined) return false
    const sections = sectionsOf(id)
    return sections !== undefined && moduleDeclares(store.meta.modules, moduleId, ...sections) === false
  }
  const inCreateMode = (id: string): boolean => creatingSection(id) && undeclaredNow(id)
  const allCards = moduleId === undefined ? [] : cardsOfLayer(store.meta.modules, layer, moduleId, excluded)
  const moduleSettings = props.moduleSettings
  const cards = moduleSettings === undefined ? allCards : allCards.filter((card) => isModuleSettingsCard(card, moduleSettings.toolsDeclared))
  const params = cards.filter((card) => card.kind === 'param').map((card) => card.id)
  const capabilities = cards.filter(card => {
    if (card.kind !== 'catalogCapability') return card.kind === 'capability'
    return !params.includes(card.id) || (card.id !== 'tool-git-bash' && card.id !== 'present-as')
  })
  const assets = cards.filter((card) => card.kind === 'asset' || (card.kind === 'add' && inCreateMode(card.id))).map((card) => card.id)
  const pendingAdds = cards.filter((card) => card.kind === 'add' && !creatingSection(card.id)).map((card) => card.id)
  const instanceId = `layer-${moduleId}-${layer}-${props.configId ?? 'standalone'}`
  const canEdit = moduleId !== undefined && canEditModule(store.fields, store.meta.modules, moduleId)
  const keyword = (props.keyword ?? '').trim().toLowerCase()
  const matches = (id: string): boolean => layerCardSearchText(id, t).includes(keyword)
  const variables = moduleId !== undefined && assets.includes('variables') ? store.moduleVariables(moduleId) : undefined
  const variableScope = variables && matches('variables') ? variables.scope : undefined
  const wantsParams = params.some(matches)
  const { openParams, openModuleVariables } = store
  useEffect(() => {
    if (moduleId !== undefined && wantsParams) return openParams(moduleId)
  }, [openParams, moduleId, wantsParams])
  useEffect(() => {
    if (moduleId !== undefined && variableScope) return openModuleVariables(moduleId, variableScope)
  }, [openModuleVariables, moduleId, variableScope])
  if (moduleId === undefined) return null
  if (params.length === 0 && capabilities.length === 0 && assets.length === 0 && pendingAdds.length === 0) return null
  const afterDeclared = (): void => { void store.load({ silent: true }) }
  const capabilityList = capabilities.some(card => matches(card.id)) && (
    <section className={css.group} data-layer-capabilities={layer} aria-label={t('modules.layer.assembled')}>
      <h4 className={css.groupTitle}>{t(toolPipeline ? 'modules.layer.declaredTools' : 'modules.layer.assembled')}</h4>
      <ul className={css.capabilities}>{capabilities.filter(card => matches(card.id)).map(({ id, kind }) => {
        if (kind !== 'catalogCapability') return <LayerCapabilityRow key={id} store={store} t={t} moduleId={moduleId} capabilityId={id} compact={toolPipeline} />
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
      {moduleSettings === undefined && <div className={css.actions}>
        <ModuleCapabilityCreateMenu store={store} t={t} layer={layer} moduleId={moduleId} excludeCapabilities={excluded} onCreated={props.onCreated} />
      </div>}
      {pendingAdds.map((id) => (
        <section key={id} className={css.asset} data-layer-asset-add={id} aria-label={t(CARD_LABEL_KEYS[id] ?? 'modules.layer.asset')}>
          <h4 className={css.groupTitle}>{t(CARD_LABEL_KEYS[id] ?? 'modules.layer.asset')}</h4>
          <p className={styles.configFieldHint}>{t('declare.createHint')}</p>
          <Button size="sm" variant="outline" type="button" disabled={!canEdit}
            data-declare-section={LAYER_ASSET_SECTIONS[id]?.[0] ?? id}
            aria-label={`${t('declare.add', { name: t(CARD_LABEL_KEYS[id] ?? 'modules.layer.asset') })} · ${t('rules.source', { module: moduleId })}`}
            onClick={() => setCreating(current => [...current, creatingKey(id)])}>
            {t('declare.add', { name: t(CARD_LABEL_KEYS[id] ?? 'modules.layer.asset') })}
          </Button>
        </section>
      ))}
      {toolPipeline && capabilityList}
      {params.map((card) => (
        <section key={card} hidden={!matches(card)} className={css.group} data-layer-param-group={card}
          aria-label={t(CARD_LABEL_KEYS[card] ?? 'modules.group.other')}>
          {!toolPipeline &&
            <h4 className={css.groupTitle}>{t(CARD_LABEL_KEYS[card] ?? 'modules.group.other')}</h4>}
          <div className={css.paramFields} data-layer-param-fields={card}>
            <EngineParamFields store={store} moduleId={moduleId} card={card} t={t} audience={props.audience} instanceId={`${instanceId}-${props.audience ?? 'shared'}-${card}`} />
          </div>
        </section>
      ))}
      {!toolPipeline && capabilityList}
      {assets.map((id) => (
        <section key={id} hidden={!matches(id)} className={css.asset} data-layer-asset={id} aria-label={t(CARD_LABEL_KEYS[id] ?? 'modules.layer.asset')}>
          {id === 'variables' && variables !== undefined && (
            <TemplateVariablesModuleCard
              key={moduleId}
              t={t}
              scope={variables.scope}
              onScopeChange={scope => store.setModuleVariablesScope(moduleId, scope)}
              inheritedVariables={variables.inherited}
              loading={variables.loading}
              error={variables.error}
              templateVariables={variables.values}
              setTemplateVariables={value => store.setModuleVariables(moduleId, value)}
              templateVariablesEnabled={variables.enabled}
              setTemplateVariablesEnabled={value => store.setModuleVariablesEnabled(moduleId, value)}
              saveTemplateVariables={async (next, enabled) => {
                const saved = await store.saveModuleVariables(moduleId, next, enabled)
                if (saved && inCreateMode('variables')) afterDeclared()
                return saved
              }}
              publicationPending={variables.publicationPending}
              retryPublication={() => store.retryModuleVariablesPublication(moduleId)}
              disabled={!canEdit}
            />
          )}
          {id === 'main-model' && <CurrentSessionModel store={store} t={t} />}
          {id === 'custom-tools' && (props.toolEditor ?? (
            <CustomToolsCard key={moduleId} moduleId={moduleId} t={t} onNotice={store.showNotice}
              store={store} visible={matches(id)} disabled={!canEdit}
              onChooseTemplate={props.onChooseToolTemplate === undefined ? undefined : (anchor) => props.onChooseToolTemplate!(moduleId, anchor)}
              undeclared={undeclaredNow(id)} onDeclared={undeclaredNow(id) ? afterDeclared : undefined} />
          ))}
        </section>
      ))}
    </div>
  )
}

function LayerSettingsFocus(props: { layer?: string; token: number }): ReactNode {
  const { layer, token } = props
  useEffect(() => {
    if (layer === undefined) return
    return scrollToCreatedCard(`[data-layer-settings="${cssEscapeId(layer)}"]`)
  }, [layer, token])
  return null
}

interface InjectionPointSlots {
  beforeCards: ReactNode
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
  audience?: 'main' | 'subagent'
  focusCapability?: { id: string; token: number; layer?: string }
  onCreated?: (capabilityId: string) => void
  excludeCapabilities?: readonly string[]
}

export function injectionPointSlots(input: InjectionPointSlotsInput): InjectionPointSlots {
  const { store, t, audience } = input
  const excluded = input.excludeCapabilities ?? []
  const beforeCards = (
    <>
      <LayerSettingsFocus layer={input.focusCapability?.layer} token={input.focusCapability?.token ?? 0} />
    </>
  )
  return {
    beforeCards,
    renderLayerSettings: (layer: string, config: PromptConfigDraft, moduleId: string, onChooseToolTemplate: (moduleId: string, anchor: HTMLButtonElement) => void) => (
      <LayerSettingsContent
        key={`${moduleId}:${config.id}`}
        store={store}
        t={t}
        layer={layer}
        moduleId={moduleId}
        configId={config?.id}
        excludeCapabilities={input.excludeCapabilities}
        onChooseToolTemplate={onChooseToolTemplate}
        onCreated={input.onCreated}
        keyword={input.keyword}
        audience={audience}
      />
    ),
    renderModuleSettings: (moduleId, layer, onChooseToolTemplate) => {
      const module = store.meta.modules?.find(item => item.id === moduleId)
      if (!module?.enabled || module.broken !== undefined || module.renderable === false) return null
      const query = (input.keyword ?? '').trim().toLowerCase()
      const matchesModule = `${module.name ?? ''} ${moduleId}`.toLowerCase().includes(query)
      return <LayerSettingsContent store={store} t={t} layer={layer} moduleId={moduleId} configId={`module-${layer}`}
        excludeCapabilities={excluded} keyword={matchesModule ? '' : input.keyword} audience={audience}
        moduleSettings={{ toolsDeclared: toolSettingsDeclared(module) }} onChooseToolTemplate={onChooseToolTemplate} />
    },
    hasLayerSettings: (layer: string, moduleId: string) => cardsOfLayer(store.meta.modules, layer, moduleId, excluded)
      .some((card) => card.kind !== 'missingCapability'),
    renderInstructionSettings: (config: PromptConfigDraft) => (
      <EngineParamField store={store} param="instructionHint" t={t} instanceId={`instruction-${config.id}`} global />
    ),
    layerCards: (layer: string, moduleId: string) => cardsOfLayer(store.meta.modules, layer, moduleId, excluded)
      .filter((card) => card.kind !== 'add' && card.kind !== 'missingCapability')
      .map((card) => ({ ...card, searchText: layerCardSearchText(card.id, t) })),
  }
}
