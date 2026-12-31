import { useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Button } from '../../ui/Button.tsx'
import { IconAddOutlineRegular } from '../../ui/icons.tsx'
import type { ModuleActionsPort, ModuleFactsPort } from '../../data/store-ports.ts'
import { capabilityLabel, type PromptToolTranslate } from '../../locales.ts'
import { canEditModule } from '../../data/module-subject.ts'
import { layerCards } from '../../data/layer-cards.ts'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import css from './module-picker-cards.module.css'

interface ModuleCreateItem {
  id: string
  label: string
}

function CreateCommands({ label, trigger, items, onSelect }: {
  label: string
  trigger: RefObject<HTMLButtonElement | null>
  items: () => readonly ModuleCreateItem[]
  onSelect: (id: string) => void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const close = (): void => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  return <div className={css.commands} onKeyDown={event => {
    if (!open || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    event.stopPropagation()
    event.preventDefault()
    close()
  }}>
    <Button icon ref={trigger} aria-label={label} data-action-hint="" aria-expanded={open} aria-controls={open ? listId : undefined}
      onClick={() => setOpen(!open)}><IconAddOutlineRegular /></Button>
    {open && <ul id={listId} aria-label={label}>
      {items().map(item => <li key={item.id}>
        <Button variant="outline" data-action-hint={item.id} onClick={() => { close(); onSelect(item.id) }}>{item.label}</Button>
      </li>)}
    </ul>}
  </div>
}

const noExcludedCapabilities: readonly string[] = []

export function ModuleCapabilityCreateMenu(props: {
  store: ModuleFactsPort & ModuleActionsPort
  t: PromptToolTranslate
  moduleId: string
  layer: string
  excludeCapabilities?: readonly string[]
}): ReactNode {
  const { store, t, moduleId, layer } = props
  const excludeCapabilities = props.excludeCapabilities?.length ? props.excludeCapabilities : noExcludedCapabilities
  const [receipt, setReceipt] = useState<{ moduleId: string; publication?: { pending: boolean; error?: string } }>()
  const publication = receipt?.moduleId === moduleId ? receipt.publication : undefined
  const fallbackAnchor = useRef<HTMLButtonElement>(null)
  const modules = store.meta.modules
  const editable = canEditModule(modules, moduleId)
  const capabilities = useMemo(() => editable
    ? layerCards(modules, layer, moduleId, excludeCapabilities).filter(card => card.kind === 'missingCapability')
    : [], [editable, modules, layer, moduleId, excludeCapabilities])
  if (!editable) return null
  const hasCommands = capabilities.length > 0
  if (!hasCommands && !publication?.pending) return null
  return <div data-engine-create-layer={layer}>
    {hasCommands && <CreateCommands key={moduleId} label={t('modules.addCapability')} trigger={fallbackAnchor}
      items={() => capabilities.map(({ id }) => ({ id, label: capabilityLabel(id, t) }))}
      onSelect={(id) => {
        const trigger = fallbackAnchor.current
        const panel = trigger?.closest('[data-layer-settings-content]')
        void store.createModuleCapability(moduleId, id).then((result) => {
          if (!result.ok) return
          setReceipt({ moduleId, publication: result.publication })
          requestAnimationFrame(() => {
            if (document.activeElement !== document.body && document.activeElement !== trigger) return
            panel?.querySelector<HTMLElement>(`[data-layer-capability="${id}"], [data-layer-param-group="${id}"]`)?.focus()
          })
        })
      }} />}
    <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
      onRetry={() => { void store.retryModuleCapability(moduleId).then(result => {
        if (result.ok) setReceipt({ moduleId, publication: result.publication })
      }) }} />
  </div>
}
