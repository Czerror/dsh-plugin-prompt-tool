import { useContext, useRef, useState, type ReactNode } from 'react'
import type { BridgeResponse } from '../../../shared/bridge-contract.ts'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { CanvasChoice } from '../../ui/CanvasChoice.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { SearchInput } from '../../ui/SearchInput.tsx'
import css from './rules.module.css'

interface ToolLists { allow?: string[]; deny?: string[] }

function updateLists({ allow, deny }: ToolLists, edits: Map<string, string>): ToolLists {
  const lists: ToolLists = {}
  for (const [key, list] of [['allow', allow], ['deny', deny]] as const) {
    const added = [...edits].filter(([, value]) => value === key).map(([name]) => name)
    if (list || added.length) lists[key] = [...(list ?? []).filter(name => !edits.has(name)), ...added]
  }
  return lists
}

export function ToolCatalog(props: ToolLists & {
  t: PromptToolTranslate
  sessionId: string
  disabled?: boolean
  discoveryTool?: string
  onChange: (lists: ToolLists) => void
}): ReactNode {
  const { t, sessionId, allow, deny, discoveryTool, disabled } = props
  const save = useContext(AutoSaveSelection)
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<BridgeResponse<'toolCatalog'>>()
  const [query, setQuery] = useState('')
  const [edits, setEdits] = useState(new Map<string, string>())
  const request = useRef(0)
  const button = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const load = (): void => {
    const id = ++request.current
    setOpen(true)
    setResult(undefined)
    void bridgeCall(t, 'toolCatalog', { sessionId }).then(response => {
      if (request.current === id) setResult(response)
    })
  }
  const title = t('rules.catalog.title')
  const trigger = <Button ref={button} variant="outline" aria-haspopup="dialog" onClick={load}>{title}</Button>
  if (!open) return trigger
  const close = (): void => {
    request.current++
    setResult(undefined)
    setOpen(false)
    setQuery('')
    setEdits(new Map())
  }
  const tools = result?.ok ? result.value.tools : []
  const needle = query.trim().toLowerCase()
  const matches = needle ? tools.filter(({ name, description }) =>
    name.toLowerCase().includes(needle) || description?.toLowerCase().includes(needle)) : tools
  const next = updateLists(props, edits)
  const clearsLast = !!allow?.length && !next.allow?.length
  const dynamic = discoveryTool && !next.deny?.includes('unlock_tools') && !next.deny?.includes(discoveryTool)
    && tools.some(tool => tool.name === discoveryTool)
  const excluded = new Set(deny)
  const resident = new Set(allow)
  const footer = <div className={css.catalogFooter}>
    {clearsLast && <span role="alert">{t('rules.surface.clearLastHint')}</span>}
    <span className={css.status} role="status">{t('rules.catalog.count', { total: tools.length, count: matches.length })}</span>
    {!disabled && <Button variant={clearsLast ? 'outline' : 'primary'} data-danger={clearsLast || undefined} disabled={!edits.size} onClick={() => {
      props.onChange(next)
      close()
      if (save) queueMicrotask(save)
    }}>{clearsLast ? t('rules.surface.clearLast') : t('rules.catalog.apply', { count: edits.size })}</Button>}
  </div>
  return <>
    {trigger}
    <DialogSurface title={title} closeLabel={t('choice.close')} onClose={close}
      initialFocusRef={search} returnFocusRef={button} footer={footer}>
      <div className={css.catalogSearch}>
        <SearchInput ref={search} aria-label={t('rules.catalog.search')} placeholder={t('rules.catalog.search')}
          value={query} onChange={event => setQuery(event.currentTarget.value)} />
      </div>
      {!result ? <p role="status">{t('app.loading')}</p> : !result.ok
        ? <p className={css.error} role="alert">{result.message}</p>
        : !result.value.complete && <p role="alert">{t('rules.catalog.partial')}</p>}
      {result && (!result.ok || !result.value.complete) && <Button variant="outline" disabled={!!edits.size} onClick={load}>{t('workspace.retry')}</Button>}
      {result?.ok && result.value.complete && !tools.length && <p role="status">{t('rules.catalog.empty')}</p>}
      {tools.length > 0 && <p className={css.status}>{t('rules.catalog.hint')}</p>}
      {tools.length > 0 && discoveryTool && !dynamic && <p role="status">{t('rules.catalog.noUnlock')}</p>}
      {tools.length > 0 && !matches.length && <p role="status">{t('choice.noMatch')}</p>}
      <AutoSaveSelection.Provider value={undefined}>
        {matches.map(({ name, description }) => {
          const mode = excluded.has(name) ? 'deny' : resident.has(name) ? 'allow' : 'default'
          const middle = !allow ? 'rules.catalog.visible'
            : name.startsWith('mcp__') ? 'rules.catalog.mcp'
            : discoveryTool && (name === 'unlock_tools' || name === discoveryTool) ? 'rules.catalog.entry'
            : dynamic ? 'rules.catalog.dynamic' : 'rules.catalog.unlisted'
          return <div key={name} className={css.catalogRow}>
            <code>{name}</code>
            {description && <span className={css.status}>{description}</span>}
            <CanvasChoice t={t} ariaLabel={name} disabled={disabled} value={edits.get(name) ?? mode}
              options={[
                ...(allow ? [{ value: 'allow', label: t('rules.catalog.resident') }] : []),
                { value: 'default', label: t(middle) },
                { value: 'deny', label: t('rules.catalog.denied') },
              ]} onChange={value => {
                const changed = new Map(edits)
                if (value === mode) changed.delete(name)
                else changed.set(name, value)
                setEdits(changed)
              }} />
          </div>
        })}
      </AutoSaveSelection.Provider>
    </DialogSurface>
  </>
}
