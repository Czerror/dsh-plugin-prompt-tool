import { useEffect, useState, type ReactNode } from 'react'
import { batchSize, includeRule, planRuleBatch, type RuleBatch } from '../../data/rule-batch.ts'
import type { ModuleRuleEditor } from '../../data/use-rule-editor.ts'
import type { ModuleFactsPort } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { Menu, type MenuEntry } from '../../ui/Menu.tsx'
import { IconChevronDownOutlineRegular } from '../../ui/icons.tsx'
import css from './rules.module.css'

type BatchReceipt = { enabled: boolean; members: Map<string, string[]> }

function batchResult(receipt: BatchReceipt, owners: readonly ModuleRuleEditor[], t: PromptToolTranslate) {
  let saved = 0, unsaved = 0, unknown = 0, pending = 0, busy = false
  for (const { draft, moduleId } of owners) {
    const members = receipt.members.get(moduleId)
    if (!members) continue
    if (draft.saving) busy = true
    if (draft.pending) { unknown += members.length; continue }
    const matches = new Set(draft.saved.filter(rule => (rule.enabled !== false) === receipt.enabled).map(rule => rule.id))
    for (const id of members) {
      if (!matches.has(id)) unsaved++
      else {
        saved++
        if (draft.publicationPending) pending++
      }
    }
  }
  const clean = !busy && !unknown && !pending && !owners.some(({ draft, moduleId }) => receipt.members.has(moduleId) && draft.error)
  const text = busy ? t('rules.saving') : [
    t('rules.batchSaved', { count: saved }),
    unsaved ? t('rules.batchUnsaved', { count: unsaved }) : '',
    unknown ? t('rules.batchUnknown', { count: unknown }) : '',
    pending ? t('rules.batchPublish', { count: pending }) : '',
  ].filter(Boolean).join(' · ')
  return { text, clean }
}

export function RuleBatchMenu({ owners, rows, store, t, disabled, onEdit }: {
  owners: readonly ModuleRuleEditor[]
  rows: readonly { moduleId: string; entry: { key: string } }[]
  store: ModuleFactsPort
  t: PromptToolTranslate
  disabled: boolean
  onEdit?: () => void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [receipt, setReceipt] = useState<BatchReceipt>()
  const result = receipt && batchResult(receipt, owners, t)
  useEffect(() => {
    if (!result?.clean) return
    const timer = window.setTimeout(() => setReceipt(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [receipt, result?.clean])
  const plan = () => {
    const visible: RuleBatch = new Map()
    for (const { moduleId, entry } of rows) includeRule(visible, moduleId, entry.key)
    return planRuleBatch(owners, visible, store.meta.modules ?? [], store.getFields().modulesEnabled)
  }
  const locked = disabled || !rows.length
  const preview = open && !locked ? plan() : undefined
  const items: MenuEntry[] = []
  if (preview) {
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
    if (!preview || (id !== 'enable' && id !== 'disable')) return
    const targets = preview[id], fresh = plan()[id]
    if (!targets.size || fresh.size !== targets.size) return
    for (const [owner, keys] of targets) {
      const current = fresh.get(owner)
      if (!current || current.size !== keys.size || [...keys].some(key => !current.has(key))) return
    }
    const enabled = id === 'enable'
    const members = new Map<string, string[]>()
    for (const { moduleId, editor, draft } of owners) {
      const keys = targets.get(moduleId)
      if (!keys) continue
      members.set(moduleId, draft.entries.filter(entry => keys.has(entry.key)).map(entry => entry.value.id))
      editor.setEnabled(keys, enabled)
      void editor.submit({ target: keys })
    }
    onEdit?.()
    setReceipt({ enabled, members })
  }
  return <>
    <Menu open={!!preview} items={items} align="end" onClose={() => setOpen(false)} onSelect={apply}
      className={css.batchMenu} anchor={<Button variant="outline" disabled={locked} aria-expanded={!!preview}
        aria-haspopup="menu" aria-label={t('rules.batchActions')} onClick={() => setOpen(!open)}>
        {t('rules.batchShort')}<IconChevronDownOutlineRegular />
      </Button>} />
    {result && <p role="status" className={css.batchResult}>{result.text}</p>}
  </>
}
