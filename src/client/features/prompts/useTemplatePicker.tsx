import { useEffect, useRef, useState } from 'react'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { PromptConfigTemplateEntry } from '../../prompt-tool-types.ts'
import type { RuleDefinition } from '../../../shared/rules.ts'
import type { BridgeValueMap } from '../../../shared/bridge-contract.ts'
import { readPublication } from '../../../shared/publication.ts'
import type { DraftsPort, ModuleActionsPort, NoticePort, RuleEditingPort } from '../../data/store-ports.ts'
import type { TemplateWriteResult } from '../../data/template-rule-writer.ts'
import { copyDisabledRule } from '../../data/rule-copy.ts'
import { moduleRuleEditor, type ModuleRuleEditor } from '../../data/use-rule-editor.ts'
import { getRulesDraft } from '../../data/rule-drafts.ts'
import { createWorkspaceDrafts } from '../../data/workspace-drafts.ts'
import { INJECTION_POINT_ORDER } from '../../../shared/capabilities/module-configuration.ts'
import { insertToolTemplateIntoDraft } from '../../data/tools-editor.ts'
import { Button } from '../../ui/Button.tsx'
import { IconAddOutlineRegular, IconTemplateOutlineRegular } from '../../ui/icons.tsx'
import { TemplatePicker, TemplateTargetPicker, type TemplateTargetListEntry } from './TemplatePicker.tsx'

type Picker = { kind: 'rules' } | { kind: 'tools'; moduleId: string } | { kind: 'target'; template: PromptConfigTemplateEntry }

export function useRuleCreate(props: {
  store: RuleEditingPort & NoticePort & DraftsPort & ModuleActionsPort
  t: PromptToolTranslate
  targets: readonly TemplateTargetListEntry[]
  defaultTarget: string
  onStart: () => void
  onCancel: () => void
  onCreated: (moduleId: string, configKey: string) => void
}) {
  const { store, t, targets, onCreated, defaultTarget } = props
  const [pending, setPending] = useState<ModuleRuleEditor>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const [picker, setPicker] = useState<Picker>()
  const [catalog, setCatalog] = useState<BridgeValueMap['templates']>()
  const generation = useRef(0)
  useEffect(() => () => { generation.current++ }, [])

  const begin = () => {
    const draft = getRulesDraft(createWorkspaceDrafts(), defaultTarget)
    const owner = moduleRuleEditor(store, t, defaultTarget, draft, () => false, () => {
      setError(undefined)
      setPending(current => current && { ...current })
    })
    owner.editor.add({ id: 'rule', then: [], enabled: false })
    setPending(owner)
    props.onStart()
  }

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
      setSaving(false)
      if (!result.ok) {
        const reason = result.message ?? result.code
        const message = result.unconfirmed ? t('rules.createUnconfirmed') : reason ?? t('rules.create.writeFailed', { id: moduleId })
        if (pending) setError(message)
        else store.showNotice('error', message)
        return
      }
      setPending(undefined)
      const publication = readPublication(result.value)
      const entry = store.editorDrafts.rules.get(moduleId)?.entries.find(row => !row.deleted && row.previousId === result.value.createdRuleId)
      if (!result.localConflict && !result.refreshError && entry) onCreated(moduleId, entry.key)
      else if (pending) props.onCancel()
      if (result.moduleEnableError !== undefined) {
        store.showNotice('error', t('rules.create.enableFailed', { id: moduleId, reason: result.moduleEnableError }))
      } else if (result.refreshError !== undefined) {
        store.showNotice('error', t('rules.create.refreshFailed', { id: moduleId }))
      } else if (result.localConflict || !entry) {
        store.showNotice('error', t('rules.create.localConflict', { id: moduleId }))
      } else if (publication.pending) {
        store.showNotice('error', `${t('publication.pending')} ${publication.error ?? t('publication.retry')}`)
      } else {
        store.showNotice('ok', t(spec.enabled ? 'rules.create.enabled' : 'templates.inserted', { id: entry.value.id, module: moduleId }))
      }
    }
    setSaving(true)
    finish(await store.createTemplateRule(moduleId, spec, newlyCreated, finish))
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

  const toolbar = <>
    <Button variant="primary" disabled={saving} onClick={begin}
      data-action-hint={t('rules.create.blankHint', { name: targets.find(item => item.id === defaultTarget)?.name || defaultTarget })}>
      <IconAddOutlineRegular />{t('rules.create.blank')}
    </Button>
    <Button variant="outline" disabled={saving} aria-haspopup="dialog" data-action-hint={t('rules.create.templateHint')}
      aria-expanded={picker?.kind === 'rules' || picker?.kind === 'target'}
      onClick={event => { void openPicker(event.currentTarget) }}><IconTemplateOutlineRegular />{t('templates.aria')}</Button>
  </>
  const dialogs = picker?.kind === 'target'
    ? <TemplateTargetPicker t={t} template={picker.template} modules={targets}
      onPick={(moduleId, newlyCreated) => { void writeInto(moduleId, copyDisabledRule(picker.template.spec, picker.template.spec.id), newlyCreated) }}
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
  const creation = pending && {
    targets, saving, error,
    onModuleChange(moduleId: string) { setPending({ ...pending, moduleId }); setError(undefined) },
    onCancel() { setPending(undefined); setError(undefined); props.onCancel() },
    onSave(enabled: boolean) { void writeInto(pending.moduleId, { ...pending.draft.entries[0]!.value, enabled }) },
  }
  return { toolbar, dialogs, pending, creation, openToolsForModule: (id: string, anchor: HTMLButtonElement) => { void openPicker(anchor, id) } }
}
