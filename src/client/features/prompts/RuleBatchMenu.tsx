import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { batchSize, includeRule, planRuleBatch, ruleBatchProgress, submitRuleBatch, type BatchReceipt, type RuleBatch } from '../../data/rule-batch.ts'
import type { ModuleRuleEditor } from '../../data/use-rule-editor.ts'
import type { RuleRow } from '../../data/rule-list.ts'
import type { ModuleActionsPort, ModuleFactsPort, NoticePort } from '../../data/store-ports.ts'
import { ResourceDialog } from '../modules/ResourceDialog.tsx'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { Menu, type MenuEntry } from '../../ui/Menu.tsx'
import { IconBatchOutlineRegular, IconChevronDownOutlineRegular } from '../../ui/icons.tsx'
import css from './rules.module.css'

function batchResult(receipt: BatchReceipt, owners: readonly ModuleRuleEditor[], t: PromptToolTranslate) {
  const { saved, unsaved, pending, unknown, busy, clean, remaining } = ruleBatchProgress(receipt, owners)
  const text = busy ? t('rules.saving') : [
    t('rules.batchSaved', { count: saved }),
    unsaved ? t('rules.batchUnsaved', { count: unsaved }) : '',
    unknown ? t('rules.batchUnknown', { count: unknown }) : '',
    pending ? t('rules.batchPublish', { count: pending }) : '',
  ].filter(Boolean).join(' · ')
  return { text, clean, remaining }
}

export function RuleBatchMenu({ owners, rows, store, t, disabled, selection, onEdit }: {
  owners: readonly ModuleRuleEditor[]
  rows: readonly RuleRow[]
  store: ModuleFactsPort & ModuleActionsPort & NoticePort
  t: PromptToolTranslate
  disabled: boolean
  selection?: string
  onEdit?: () => void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [composing, setComposing] = useState(false)
  const [receipt, setReceipt] = useState<BatchReceipt & { selection?: string }>()
  const result = receipt && batchResult(receipt, owners, t)
  useLayoutEffect(() => {
    if (!receipt || !result) return
    if (result.clean && receipt.selection !== selection) setReceipt(undefined)
    else if (result.remaining !== receipt.members) setReceipt({ ...receipt, members: result.remaining })
  }, [receipt, result, selection])
  useEffect(() => {
    if (!result?.clean) return
    const timer = window.setTimeout(() => setReceipt(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [receipt, result?.clean])
  const locked = disabled || !rows.length
  const items: MenuEntry[] = []
  let preview: ReturnType<typeof planRuleBatch> | undefined
  if (open && !locked) {
    const visible: RuleBatch = new Map()
    for (const { moduleId, entry } of rows) includeRule(visible, moduleId, entry.key)
    preview = planRuleBatch(owners, visible, store.meta.modules ?? [])
    items.push({ id: 'compose', label: t('refs.compose') })
    for (const id of ['enable', 'disable'] as const) {
      const targets = preview[id]
      const label = targets.size ? t(id === 'enable' ? 'rules.batchEnable' : 'rules.batchDisable',
        { count: batchSize(targets), modules: targets.size }) : t(id === 'enable' ? 'rules.noEnable' : 'rules.noDisable')
      items.push({ id, disabled: !targets.size, label })
    }
    if (preview.skipped) items.push({ id: 'group', type: 'label', text: t('rules.batchChoose', { count: preview.skipped }) })
    if (preview.unavailable) items.push({ id: 'unavailable', type: 'label', text: t('rules.batchUnavailable', { count: preview.unavailable }) })
  }
  const apply = (id: string) => {
    setOpen(false)
    if (id === 'compose') { setComposing(true); return }
    if (!preview || (id !== 'enable' && id !== 'disable')) return
    const batch = submitRuleBatch(owners, preview, id)
    onEdit?.()
    setReceipt({ ...batch, selection })
  }
  return <>
    <Menu open={!!preview} items={items} align="end" onClose={() => setOpen(false)} onSelect={apply}
      className={css.batchMenu} anchor={<Button variant="outline" aria-disabled={locked} tabIndex={locked ? -1 : undefined} aria-expanded={!!preview}
        aria-haspopup="menu" aria-label={t('rules.batchActions')} data-action-hint={preview ? undefined : ''} onClick={locked ? undefined : () => setOpen(!open)}>
        <IconBatchOutlineRegular /><IconChevronDownOutlineRegular />
      </Button>} />
    {result && <p role="status" className={css.batchResult}>{result.text}</p>}
    {composing && <ResourceDialog t={t} store={store} rows={rows} onClose={() => setComposing(false)} onSaved={onEdit} />}
  </>
}
