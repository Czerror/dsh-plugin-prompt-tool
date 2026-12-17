import { useEffect, useRef, useState, type ReactNode } from 'react'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { PromptConfigTemplateEntry } from '../../prompt-tool-types.ts'
import type { RuleDefinition } from '../../../shared/rules.ts'
import type { BridgeValueMap } from '../../../shared/bridge-contract.ts'
import { readPublication } from '../../../shared/publication.ts'
import type { DraftsPort, ModuleActionsPort, NoticePort, RuleEditingPort } from '../../data/store-ports.ts'
import type { TemplateWriteResult } from '../../data/template-rule-writer.ts'
import { copyDisabledRule } from '../../data/rule-copy.ts'
import { INJECTION_POINT_ORDER } from '../../../shared/capabilities/module-configuration.ts'
import { insertToolTemplateIntoDraft } from '../../data/tools-editor.ts'
import { Button } from '../../ui/Button.tsx'
import { IconTemplateOutlineRegular } from '../../ui/icons.tsx'
import { TemplatePicker, TemplateTargetPicker, type TemplateTargetListEntry } from './TemplatePicker.tsx'

type Picker = { kind: 'rules' } | { kind: 'tools'; moduleId: string } | { kind: 'target'; template: PromptConfigTemplateEntry }

export function useTemplateCreate(props: {
  store: RuleEditingPort & NoticePort & DraftsPort & ModuleActionsPort
  t: PromptToolTranslate
  targets: readonly TemplateTargetListEntry[]
  onCreated: (moduleId: string, configKey: string) => void
}): {
  toolbar: ReactNode
  dialogs: ReactNode
  openToolsForModule: (moduleId: string, anchor: HTMLButtonElement) => void
} {
  const { store, t, targets, onCreated } = props
  const [picker, setPicker] = useState<Picker>()
  const [catalog, setCatalog] = useState<BridgeValueMap['templates']>()
  const generation = useRef(0)
  useEffect(() => () => { generation.current++ }, [])

  const catalogTitle = (tools: boolean) => t(tools ? 'templates.group.tools' : 'templates.aria')
  const openPicker = async (anchor: HTMLButtonElement, moduleId?: string) => {
    anchor.focus({ preventScroll: true })
    setPicker(moduleId === undefined ? { kind: 'rules' } : { kind: 'tools', moduleId })
    if (catalog) return
    const name = catalogTitle(moduleId !== undefined)
    const result = await bridgeCall(t, 'templates')
    if (!result.ok) {
      store.showNotice('error', t('templates.loadFailed', { name, reason: result.message ?? t('store.bridgeUnavailable') }))
    } else if (!Array.isArray(result.value?.templates) || !Array.isArray(result.value.toolTemplates)) {
      store.showNotice('error', t('templates.emptyList', { name }))
    } else setCatalog(result.value)
  }

  const writeInto = async (moduleId: string, spec: RuleDefinition, newlyCreated?: boolean) => {
    setPicker(undefined)
    const request = generation.current
    const finish = (result: TemplateWriteResult): void => {
      if (generation.current !== request) return
      if (!result.ok) {
        const reason = result.message ?? result.code
        store.showNotice('error', result.unconfirmed ? t('rules.savePending')
          : [t('rules.create.writeFailed', { id: moduleId }), reason].filter(Boolean).join(' · '))
        return
      }
      const publication = readPublication(result.value)
      const entry = store.editorDrafts.rules.get(moduleId)?.entries.find(row => !row.deleted && row.previousId === result.value.createdRuleId)
      if (!result.localConflict && entry) onCreated(moduleId, entry.key)
      if (result.moduleEnableError !== undefined) {
        store.showNotice('error', t('rules.create.enableFailed', { id: moduleId, reason: result.moduleEnableError }))
      } else if (result.refreshError !== undefined) {
        store.showNotice('error', t('rules.create.refreshFailed', { id: moduleId }))
      } else if (result.localConflict || !entry) {
        store.showNotice('error', t('rules.create.localConflict', { id: moduleId }))
      } else if (publication.pending) {
        store.showNotice('error', `${t('publication.pending')} ${publication.error ?? t('publication.retry')}`)
      } else {
        store.showNotice('ok', t('templates.inserted', { id: entry.value.id, module: moduleId }))
      }
    }
    finish(await store.createTemplateRule(moduleId, copyDisabledRule(spec, spec.id), newlyCreated, finish))
  }

  const pickTool = (spec: Record<string, unknown>) => {
    if (picker?.kind !== 'tools') return
    const { moduleId } = picker
    setPicker(undefined)
    void insertToolTemplateIntoDraft(store.editorDrafts, moduleId, spec, t).then((result) => {
      if (result === 'duplicate') store.showNotice('error', t('customTools.duplicateId', { id: String(spec.id ?? '') }))
      else if (result === 'failed') store.showNotice('error', t('customTools.loadFailed'))
      else store.showNotice('ok', t('customTools.templateInserted', { id: String(spec.id ?? '') }))
    })
  }

  const toolbar = <Button icon aria-haspopup="dialog"
    aria-expanded={picker?.kind === 'rules' || picker?.kind === 'target'}
    aria-label={t('modules.addTemplates')} data-action-hint=""
    onClick={event => { void openPicker(event.currentTarget) }}><IconTemplateOutlineRegular /></Button>
  const dialogs = picker?.kind === 'target'
    ? <TemplateTargetPicker t={t} template={picker.template} modules={targets}
      onPick={(moduleId, newlyCreated) => { void writeInto(moduleId, picker.template.spec, newlyCreated) }}
      onCreate={async () => {
        const request = generation.current
        const moduleId = await store.createModule()
        return request === generation.current ? moduleId : undefined
      }}
      onClose={() => { generation.current++; setPicker(undefined) }} />
    : picker && <TemplatePicker t={t} title={catalogTitle(picker.kind === 'tools')}
      templates={picker.kind === 'rules' && catalog ? catalog.templates.filter(template =>
        INJECTION_POINT_ORDER.includes(template.spec.layer ?? 'pre-step')) : []}
      toolTemplates={picker.kind === 'tools' ? catalog?.toolTemplates : undefined}
      onPick={template => setPicker({ kind: 'target', template })} onPickTool={pickTool} onClose={() => setPicker(undefined)} />
  return { toolbar, dialogs, openToolsForModule: (id, anchor) => { void openPicker(anchor, id) } }
}
