import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { bridgeCall, errorMessage } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { PromptConfigTemplateEntry } from '../../prompt-tool-types.ts'
import type { RuleDefinition } from '../../../shared/rules.ts'
import { readPublication } from '../../../shared/publication.ts'
import type { DraftsPort, ModuleActionsPort, NoticePort, RuleEditingPort } from '../../data/store-ports.ts'
import type { TemplateWriteResult } from '../../data/template-rule-writer.ts'
import { BLANK_MODULE_TEMPLATE } from '../../data/module-subject.ts'
import type { ModuleCreateItem } from '../modules/EngineModuleList.tsx'
import { insertToolTemplateIntoDraft } from '../../data/tools-editor.ts'
import { Button } from '../../ui/Button.tsx'
import { TemplatePicker, TemplateTargetPicker, type TemplateTargetListEntry } from '../../ui/TemplatePicker.tsx'

export type ToolTemplateEntry = { file: string; spec: Record<string, unknown> }

type PendingTemplate = { intentId: number; entry: PromptConfigTemplateEntry }


export interface TemplatePickerTarget {
  moduleId: string
  newlyCreated?: boolean
}

export function createConfigFromTemplate(
  entry: PromptConfigTemplateEntry,
  configs: readonly RuleDefinition[],
): RuleDefinition {
  const clone = structuredClone(entry.spec)
  let suffix = 2
  while (configs.some((config) => config.id === clone.id)) clone.id = `${entry.spec.id}-${suffix++}`
  clone.enabled = false
  clone.then = clone.then.map(action => {
    if (action.kind !== 'inject-text') return action
    const config = action.config !== null && typeof action.config === 'object' && !Array.isArray(action.config) ? action.config as Record<string, unknown> : {}
    const { id: _sourceId, ...content } = config
    return { ...action, config: content }
  })
  return clone
}

export function useTemplatePicker(
  onPickConfig: (config: RuleDefinition, target: TemplatePickerTarget, file: string) => void,
  onNotice: (kind: 'ok' | 'error', message: string) => void,
  t: PromptToolTranslate,
): {
  templates: PromptConfigTemplateEntry[]
  toolTemplates: ToolTemplateEntry[]
  open: boolean
  targetOpen: boolean
  targetIntentId: number
  toolsOnly: boolean
  openPicker: (anchor: HTMLButtonElement, toolsOnly?: boolean) => void
  closePicker: () => void
  pickTemplate: (entry: PromptConfigTemplateEntry) => void
  confirmTarget: (target: TemplatePickerTarget, configsAtTarget?: readonly RuleDefinition[], expectedIntentId?: number) => void
  cancelTarget: () => void
} {
  const [templates, setTemplates] = useState<PromptConfigTemplateEntry[]>([])
  const [toolTemplates, setToolTemplates] = useState<ToolTemplateEntry[]>([])
  const [open, setOpen] = useState(false)
  const [targetOpen, setTargetOpen] = useState(false)
  const pendingEntry = useRef<PendingTemplate>(undefined)
  const targetIntentRef = useRef(0)
  useEffect(() => () => { targetIntentRef.current++ }, [])
  const [toolsOnly, setToolsOnly] = useState(false)

  const loadTemplates = async (): Promise<void> => {
    if (templates.length > 0) return
    try {
      const res = await bridgeCall('templates')
      if (!res.ok) {
        onNotice('error', t('templates.loadFailed', { reason: res.message ?? 'settings bridge unavailable' }))
        return
      }
      if (!Array.isArray(res.value.templates)) {
        onNotice('error', t('templates.emptyList'))
        return
      }
      setTemplates(res.value.templates as PromptConfigTemplateEntry[])
      setToolTemplates((res.value.toolTemplates ?? []) as ToolTemplateEntry[])
    } catch (error) {
      onNotice('error', t('templates.loadFailed', { reason: errorMessage(error) }))
    }
  }

  const openPicker = (trigger: HTMLButtonElement, toolsOnly = false): void => {
    trigger.focus({ preventScroll: true })
    setToolsOnly(toolsOnly)
    setOpen(true)
    void loadTemplates()
  }

  const closePicker = (): void => setOpen(false)

  const pickTemplate = (entry: PromptConfigTemplateEntry): void => {
    setOpen(false)
    const intentId = ++targetIntentRef.current
    pendingEntry.current = { intentId, entry }
    setTargetOpen(true)
  }

  const confirmTarget = (target: TemplatePickerTarget, configsAtTarget?: readonly RuleDefinition[], expectedIntentId?: number): void => {
    const pending = pendingEntry.current
    if (pending === undefined) return
    if (expectedIntentId !== undefined && (expectedIntentId !== targetIntentRef.current || expectedIntentId !== pending.intentId)) return
    const { entry } = pending
    pendingEntry.current = undefined
    setTargetOpen(false)
    const clone = createConfigFromTemplate(entry, configsAtTarget ?? [])
    onPickConfig(clone, target, entry.file)
  }

  const cancelTarget = (): void => { pendingEntry.current = undefined; targetIntentRef.current++; setTargetOpen(false) }

  return { templates, toolTemplates, open, targetOpen, targetIntentId: targetIntentRef.current, toolsOnly, openPicker, closePicker, pickTemplate, confirmTarget, cancelTarget }
}

export function useTemplateCreate(props: {
  store: RuleEditingPort & NoticePort & DraftsPort & ModuleActionsPort
  t: PromptToolTranslate
  items: readonly ModuleCreateItem[]
  targets: readonly TemplateTargetListEntry[]
  existingIds: readonly string[]
  onCreated: (moduleId: string, configKey: string) => void
}): {
  toolbar: ReactNode
  dialogs: ReactNode
  openToolsForModule: (moduleId: string, anchor: HTMLButtonElement) => void
} {
  const { store, t, items, targets, existingIds, onCreated } = props
  const toolModule = useRef<string>(undefined)
  const writeGeneration = useRef(0)
  useEffect(() => () => { writeGeneration.current++ }, [])
  const writeInto = useCallback(async (target: TemplatePickerTarget, config: RuleDefinition, file: string): Promise<void> => {
    const { moduleId } = target
    const generation = writeGeneration.current
    const finish = (result: TemplateWriteResult): void => {
      if (writeGeneration.current !== generation) return
      if (!result.ok) {
        const reason = result.message ?? result.code
        store.showNotice('error', result.unconfirmed ? t('rules.savePending')
          : [t('rules.create.writeFailed', { id: moduleId }), reason].filter(Boolean).join(' · '))
        return
      }
      const createdRuleId = result.value.createdRuleId ?? config.id
      const publication = readPublication(result.value)
      if (!result.localConflict) onCreated(moduleId, createdRuleId)
      if (result.moduleEnableError !== undefined) {
        store.showNotice('error', t('rules.create.enableFailed', { id: moduleId, reason: result.moduleEnableError }))
      } else if (result.refreshError !== undefined) {
        store.showNotice('error', t('rules.create.refreshFailed', { id: moduleId }))
      } else if (result.localConflict) {
        store.showNotice('error', t('rules.create.localConflict', { id: moduleId }))
      } else if (publication.pending) {
        store.showNotice('error', `${t('publication.pending')}：${publication.error ?? '请重试'}`)
      } else {
        store.showNotice('ok', t('templates.inserted', { file, id: createdRuleId }))
      }
    }
    finish(await store.createTemplateRule(moduleId, config, target.newlyCreated, finish))
  }, [onCreated, store, t])
  const picker = useTemplatePicker((config, target, file) => { void writeInto(target, config, file) }, store.showNotice, t)
  const cancelTarget = useCallback(() => {
    writeGeneration.current++
    picker.cancelTarget()
  }, [picker])
  const openToolsForModule = useCallback((moduleId: string, anchor: HTMLButtonElement): void => {
    toolModule.current = moduleId
    picker.openPicker(anchor, true)
  }, [picker])
  const pickToolTemplate = useCallback((spec: Record<string, unknown>): void => {
    const moduleId = toolModule.current
    picker.closePicker()
    if (moduleId === undefined) return
    void insertToolTemplateIntoDraft(store.editorDrafts, moduleId, spec).then((result) => {
      if (result === 'duplicate') store.showNotice('error', t('customTools.duplicateId', { id: String(spec.id ?? '') }))
      else if (result === 'failed') store.showNotice('error', t('customTools.loadFailed'))
      else store.showNotice('ok', t('customTools.templateInserted', { id: String(spec.id ?? '') }))
    })
  }, [picker, store, t])
  const toolbar = items.length > 0 && <Button shape="pill" variant="outline" aria-haspopup="dialog"
    aria-expanded={!picker.toolsOnly && (picker.open || picker.targetOpen)}
    aria-label={t('modules.addTemplates')} title={t('modules.addTemplates')}
    onClick={event => picker.openPicker(event.currentTarget)}>{t('modules.addTemplatesButton')}</Button>
  const dialogs = <>
    {picker.open && <TemplatePicker t={t} templates={picker.toolsOnly ? [] : picker.templates.filter(template =>
      items.some(item => item.id === `tpl:${template.spec.layer ?? 'pre-step'}`))}
      toolTemplates={picker.toolsOnly ? picker.toolTemplates : undefined}
      onPick={picker.pickTemplate} onPickTool={pickToolTemplate} onClose={picker.closePicker} />}
    {picker.targetOpen && <TemplateTargetPicker t={t} modules={targets}
      existingIds={existingIds}
      newModuleTemplate={BLANK_MODULE_TEMPLATE}
      onPick={(moduleId, newlyCreated) => picker.confirmTarget({ moduleId, newlyCreated }, undefined, picker.targetIntentId)}
      onCreate={store.createModule === undefined ? undefined : async () => {
        const generation = writeGeneration.current
        const moduleId = await store.createModule!()
        if (generation !== writeGeneration.current) return undefined
        return moduleId
      }}
      onClose={cancelTarget} />}
  </>
  return { toolbar, dialogs, openToolsForModule }
}
