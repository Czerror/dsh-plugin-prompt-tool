import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button } from '../../ui/Button.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import type { FieldDraft } from '../../data/workspace-drafts.ts'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { FormField } from '../../ui/FormField.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { IconAddOutlineRegular, IconChevronDownOutlineRegular, IconCopyOutlineRegular, IconTrashOutlineRegular } from '../../ui/icons.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import type { PromptToolTranslate } from '../../locales.ts'
import { patchToolParameter } from './custom-tool-parameters.ts'
import { MODULE_TOOL_NAMES } from '../../../shared/capabilities/module-configuration.ts'
import sharedCss from '../../ui/controls.module.css'
import featureCss from './tools.module.css'

const styles = { ...sharedCss, ...featureCss }
const BUILTIN_TOOL_NAMES = Object.values(MODULE_TOOL_NAMES)

export const KIND_OPTIONS = ['shell', 'http', 'delegate', 'fs', 'ask-user'] as const
export const FS_ACTIONS = ['read', 'write', 'append', 'list', 'delete'] as const
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] as const
const SHELLS = ['pwsh', 'powershell', 'cmd', 'sh', 'bash'] as const
export const SCHEMA_TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json', 'oneOf'] as const

import type { ToolDraft } from '../../data/workspace-drafts.ts'
export type { ToolDraft }

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function ParameterRowsEditor(props: { t: PromptToolTranslate; value: ToolDraft | undefined; disabled: boolean; onChange: (value: ToolDraft | undefined) => void; onRemove: (value: ToolDraft | undefined) => void }): ReactNode {
  const { t, disabled } = props
  const params = asRecord(props.value)
  const rows = Object.entries(params)
  const duplicateErrorId = useId()
  const [duplicate, setDuplicate] = useState<{ key: string; text: string }>()
  const addButton = useRef<HTMLButtonElement>(null)
  const names = useRef<(HTMLInputElement | null)[]>([])
  const focusAfterEdit = useRef<{ index: number; trigger: HTMLButtonElement }>(undefined)
  useEffect(() => {
    const target = focusAfterEdit.current
    if (!target || disabled) return
    focusAfterEdit.current = undefined
    if (document.activeElement !== document.body && document.activeElement !== target.trigger) return
    const field = names.current[Math.min(target.index, rows.length - 1)] ?? addButton.current
    field?.focus()
  }, [disabled, rows.length])
  const commit = (next: Array<[string, unknown]>, update = props.onChange): void => {
    update(next.length > 0 ? Object.fromEntries(next) : undefined)
  }
  const removeButton = (key: string, index: number) => (
    <Button icon data-danger data-action-hint="" aria-label={t('toolEditor.params.removeAria', { key: key || index + 1 })}
      onClick={event => {
        if (event.detail === 0) focusAfterEdit.current = { index, trigger: event.currentTarget }
        if (duplicate?.key === key) setDuplicate(undefined)
        commit(rows.filter((_, at) => at !== index), props.onRemove)
      }}><IconTrashOutlineRegular /></Button>
  )
  const setRow = (index: number, patch: Partial<{ key: string; type: string; required: boolean; description: string }>): void => {
    const { key, ...changes } = patch
    const previous = rows[index]![0]
    if (key !== undefined) {
      if (key !== previous && Object.hasOwn(params, key)) {
        setDuplicate({ key: previous, text: key })
        return
      }
      setDuplicate(undefined)
    }
    commit(rows.map(([name, spec], at) => at === index ? [key ?? name, patchToolParameter(asRecord(spec), changes)] : [name, spec]))
  }
  return (
    <div className={`${styles.configFieldStack} ${styles.parameters}`}>
      <div className={styles.customToolActions}>
        <span className={styles.configFieldLabel}>{t('toolEditor.params.label')} <span className={styles.toolCount}>{rows.length}</span></span>
        <Button ref={addButton} aria-label={t('toolEditor.params.add')} data-action-hint=""
          disabled={disabled || rows.some(([key]) => key.trim() === '')}
          onClick={event => {
            if (event.detail === 0) focusAfterEdit.current = { index: rows.length, trigger: event.currentTarget }
            commit([...rows, ['', { type: 'string' }]])
          }}>
          <IconAddOutlineRegular />{t('toolEditor.params.addButton')}
        </Button>
        {rows.length === 1 && removeButton(rows[0]![0], 0)}
      </div>
      {rows.length === 0 && <p className={styles.configFieldHint}>{t('toolEditor.params.empty')}</p>}
      {rows.map(([key, spec], index) => {
        const record = asRecord(spec)
        const type = typeof record.type === 'string' ? record.type : Array.isArray(record.oneOf) ? 'oneOf' : 'json'
        return <div key={index} className={styles.parameterRow} data-single={rows.length === 1 || undefined}>
          <TextInput className={styles.parameterName} ref={input => { names.current[index] = input }} aria-label={t('toolEditor.params.nameAria')} value={duplicate?.key === key ? duplicate.text : key} spellCheck={false} placeholder={t('toolEditor.params.namePlaceholder')}
            aria-invalid={duplicate?.key === key} aria-describedby={duplicate?.key === key ? duplicateErrorId : undefined}
            onChange={(e) => setRow(index, { key: e.target.value })} />
          <MenuSelect compact disabled={disabled} ariaLabel={t('toolEditor.params.typeAria')} value={type}
            options={SCHEMA_TYPES.map((type) => ({ value: type, label: type }))}
            onChange={(type) => setRow(index, { type })} />
          <HintTooltip label={t('toolEditor.params.requiredHint')}>
            <span className={styles.customToolToggle}>{t('toolEditor.params.requiredAria')}
              <Switch label={t('toolEditor.params.requiredAria')} checked={record.required === true}
                onChange={(checked) => setRow(index, { required: checked })} />
            </span>
          </HintTooltip>
          <TextInput className={styles.parameterDescription} aria-label={t('toolEditor.params.descriptionAria')} value={typeof record.description === 'string' ? record.description : ''} spellCheck={false} placeholder={t('toolEditor.params.descriptionPlaceholder')}
            onChange={(e) => setRow(index, { description: e.target.value })} />
          {rows.length > 1 && removeButton(key, index)}
          {duplicate?.key === key && <span id={duplicateErrorId} role="alert" className={styles.configFieldError}>{t('toolEditor.params.duplicateName')}</span>}
        </div>
      })}
    </div>
  )
}

function ToolJsonField(props: { t: PromptToolTranslate; label: string; value: ToolDraft; drafts?: Map<string, FieldDraft>; draftKey: string; onChange: (value: ToolDraft) => void }): ReactNode {
  const { t } = props
  const serialized = JSON.stringify(props.value, null, 2)
  const retained = props.drafts?.get(props.draftKey)
  const [text, setText] = useState(retained?.text ?? serialized)
  const [error, setError] = useState(retained?.error ?? '')
  const errorId = useId()
  const remember = (nextText: string, nextError: string, source = serialized): void => {
    props.drafts?.set(props.draftKey, { source, text: nextText, error: nextError })
    setText(nextText); setError(nextError)
  }
  useEffect(() => {
    const field = props.drafts?.get(props.draftKey)
    if (field !== undefined && field.text !== field.source) return
    remember(serialized, '')
  }, [serialized, props.draftKey])
  const label = `${props.label} JSON`
  return <div className={styles.jsonRow}>
    <details className={styles.jsonField}>
      <summary aria-label={label} aria-describedby={error ? errorId : undefined}>
        <IconChevronDownOutlineRegular /><span>{props.label}</span>
        <span className={styles.jsonBadge}>{error ? t('toolEditor.json.error') : 'JSON'}</span>
      </summary>
      <textarea className={styles.configTextarea} rows={5} aria-label={label} aria-invalid={error.length > 0}
        aria-describedby={error ? errorId : undefined}
        value={text} spellCheck={false} onChange={(event) => remember(event.target.value, '')}
        onBlur={() => {
          try {
            const value: unknown = JSON.parse(text.trim() || '{}')
            if (value === null || typeof value !== 'object' || Array.isArray(value)) { remember(text, t('toolEditor.json.mustBeObject')); return }
            const accepted = JSON.stringify(value, null, 2)
            remember(accepted, '', accepted)
            props.onChange(value as ToolDraft)
          } catch { remember(text, t('toolEditor.json.invalid')) }
        }} />
      <p className={styles.configFieldHint}>{t('toolEditor.json.hint')}</p>
    </details>
    {error && <p className={styles.configFieldError} id={errorId} role="alert">{error}</p>}
  </div>
}

export function CustomToolEditor(props: {
  t: PromptToolTranslate
  tool: ToolDraft
  fieldDrafts?: Map<string, FieldDraft>
  index: number
  disabled: boolean
  onPatch: (patch: Partial<ToolDraft>) => void
  onRemoveParameter: (parameters: ToolDraft | undefined) => void
  onMoveUp: () => void
  onMoveDown: () => void
  onDuplicate: () => void
  onRemove: () => void
  canMoveUp: boolean
  canMoveDown: boolean
}): ReactNode {
  const { tool, index, t, disabled } = props
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const removeButton = useRef<HTMLButtonElement>(null)
  const timeoutId = useId()
  const timeoutKey = `${String(tool.id ?? index)}:timeout`
  const timeoutRetained = props.fieldDrafts?.get(timeoutKey)
  const [timeoutDraft, setTimeoutDraft] = useState<string | undefined>(timeoutRetained?.text)
  const [timeoutError, setTimeoutError] = useState(timeoutRetained?.error ?? '')
  useEffect(() => { if (disabled) setConfirmingDelete(false) }, [disabled])
  const execute = asRecord(tool.execute)
  const kind = typeof execute.kind === 'string' ? execute.kind : 'shell'
  const name = typeof tool.name === 'string' ? tool.name : ''
  const id = typeof tool.id === 'string' ? tool.id : `tool-${index + 1}`
  const description = typeof tool.description === 'string' ? tool.description : ''
  const enabled = tool.enabled !== false
  const patchExecute = (patch: Record<string, unknown>): void => {
    props.onPatch({ execute: { ...execute, ...patch } })
  }
  return (
    <fieldset className={styles.customToolForm} disabled={disabled} aria-label={name || id}>
      <div className={styles.customToolActions}>
        <div className={styles.customToolToggle}>
          <span className={styles.configFieldLabel}>{t('toolEditor.enable.label')}</span>
          <HintTooltip label={enabled ? t('toolEditor.enable.hint.on') : t('toolEditor.enable.hint.off')}>
            <Switch label={t('toolEditor.enable.aria', { id })} checked={enabled} disabled={disabled}
              onChange={(next) => props.onPatch({ enabled: next })} />
          </HintTooltip>
        </div>
        <Button icon aria-label={t('toolEditor.moveUp')} data-action-hint="" disabled={!props.canMoveUp} onClick={props.onMoveUp}>
          <IconChevronDownOutlineRegular className={styles.up} />
        </Button>
        <Button icon aria-label={t('toolEditor.moveDown')} data-action-hint="" disabled={!props.canMoveDown} onClick={props.onMoveDown}>
          <IconChevronDownOutlineRegular />
        </Button>
        <Button icon aria-label={t('toolEditor.duplicate')} data-action-hint="" onClick={props.onDuplicate}><IconCopyOutlineRegular /></Button>
        <Button ref={removeButton} icon aria-label={t('toolEditor.remove')} data-action-hint="" data-danger
          onClick={() => setConfirmingDelete(true)}><IconTrashOutlineRegular /></Button>
      </div>
      {confirmingDelete && !disabled && <ConfirmDialog title={t('card.deleteTitle', { name: name || id })}
        description={t('card.deleteDescription', { name: name || id })}
        confirmLabel={t('toolEditor.confirmRemove')} cancelLabel={t('toolEditor.cancel')}
        returnFocusRef={removeButton}
        onConfirm={props.onRemove} onCancel={() => setConfirmingDelete(false)} />}
      <FormField className={styles.inlineField} label={t('toolEditor.field.id')}>
        <TextInput aria-label={t('toolEditor.field.idAria')} value={id} spellCheck={false}
          onChange={(e) => props.onPatch({ id: e.target.value })} />
      </FormField>
      <FormField className={styles.inlineField} label={t('toolEditor.field.name')} hintMode="tooltip" hint={t('toolEditor.field.nameHint')}>
        <TextInput aria-label={t('toolEditor.field.nameAria')} value={name} spellCheck={false} placeholder="my_tool"
          onChange={(e) => props.onPatch({ name: e.target.value })} />
      </FormField>
      <FormField className={styles.inlineField} label={t('toolEditor.field.description')} hintMode="tooltip" hint={t('toolEditor.field.descriptionHint')}>
        <textarea className={styles.configTextarea} rows={2} aria-label={t('toolEditor.field.descriptionAria')} value={description} spellCheck={false}
          placeholder={t('toolEditor.field.descriptionPlaceholder')}
          onChange={(e) => props.onPatch({ description: e.target.value })} />
      </FormField>
      <FormField className={styles.inlineField} label={t('toolEditor.field.kind')} hintMode="tooltip" hint={t('toolEditor.field.kind.hint')}>
        <MenuSelect compact disabled={disabled} ariaLabel={t('toolEditor.field.kindAria')} value={kind}
          options={KIND_OPTIONS.map((option) => ({ value: option, label: option }))}
          onChange={(value) => patchExecute({ kind: value, ...(value === 'fs' && execute.action === undefined ? { action: 'read' } : {}) })} />
      </FormField>
      {kind === 'shell' && (
        <>
          <FormField label={t('toolEditor.field.command')} hint={t('toolEditor.field.command.hint')}>
            <textarea className={styles.configTextarea} rows={3} aria-label={t('toolEditor.field.commandAria')} spellCheck={false}
              value={typeof execute.command === 'string' ? execute.command : ''} placeholder="Write-Output {{args.x}}"
              onChange={(e) => patchExecute({ command: e.target.value })} />
          </FormField>
          <FormField className={styles.inlineField} label={t('toolEditor.field.shell')} hintMode="tooltip" hint={t('toolEditor.field.shell.hint')}>
            <MenuSelect compact disabled={disabled} ariaLabel="shell"
              value={typeof execute.shell === 'string' ? execute.shell : 'pwsh'}
              options={SHELLS.map((shell) => ({ value: shell, label: shell }))}
              onChange={(value) => patchExecute({ shell: value })} />
          </FormField>
        </>
      )}
      {kind === 'http' && (
        <>
          <FormField className={styles.inlineField} label={t('toolEditor.field.url')} hintMode="tooltip" hint={t('toolEditor.field.url.hint')}>
            <TextInput aria-label={t('toolEditor.field.urlAria')} spellCheck={false}
              value={typeof execute.url === 'string' ? execute.url : ''} placeholder="https://…/{{args.q}}"
              onChange={(e) => patchExecute({ url: e.target.value })} />
          </FormField>
          <FormField className={styles.inlineField} label={t('toolEditor.field.method')}>
            <MenuSelect compact disabled={disabled} ariaLabel={t('toolEditor.field.methodAria')}
              value={typeof execute.method === 'string' ? execute.method : 'GET'}
              options={HTTP_METHODS.map((method) => ({ value: method, label: method }))}
              onChange={(value) => patchExecute({ method: value })} />
          </FormField>
        </>
      )}
      {kind === 'delegate' && (
        <FormField className={styles.inlineField} label={t('toolEditor.field.delegate')} hintMode="tooltip" hint={t('toolEditor.field.delegate.hint', { names: BUILTIN_TOOL_NAMES.join(' / ') })}>
          <TextInput aria-label={t('toolEditor.field.delegateAria')} spellCheck={false}
            value={typeof execute.tool === 'string' ? execute.tool : ''} placeholder={MODULE_TOOL_NAMES.rulesEdit}
            onChange={(e) => patchExecute({ tool: e.target.value })} />
        </FormField>
      )}
      {kind === 'fs' && (
        <>
          <FormField className={styles.inlineField} label={t('toolEditor.field.action')}>
            <MenuSelect compact disabled={disabled} ariaLabel={t('toolEditor.field.fsActionAria')}
              value={typeof execute.action === 'string' && (FS_ACTIONS as readonly string[]).includes(execute.action) ? execute.action : 'read'}
              options={FS_ACTIONS.map((action) => ({ value: action, label: action }))}
              onChange={(value) => patchExecute({ action: value })} />
          </FormField>
          <FormField className={styles.inlineField} label={t('toolEditor.field.path')} hint={t('toolEditor.field.path.hint')}>
            <TextInput variant="directory" compact aria-label={t('toolEditor.field.pathAria')} spellCheck={false}
              value={typeof execute.path === 'string' ? execute.path : ''} placeholder="data/{{args.name}}.json"
              onChange={(e) => patchExecute({ path: e.target.value })} />
          </FormField>
          {(execute.action === 'write' || execute.action === 'append' || String(execute.action).includes('{{args.')) && (
            <FormField label={t('toolEditor.field.content')} hint={t('toolEditor.field.content.hint')}>
              <textarea className={styles.configTextarea} rows={4} aria-label={t('toolEditor.field.contentAria')} spellCheck={false}
                value={typeof execute.content === 'string' ? execute.content : ''}
                onChange={(event) => patchExecute({ content: event.target.value })} />
            </FormField>
          )}
        </>
      )}
      {kind === 'ask-user' && (
        <FormField className={styles.inlineField} label={t('toolEditor.field.question')}>
          <TextInput aria-label={t('toolEditor.field.questionAria')} spellCheck={false}
            value={typeof execute.question === 'string' ? execute.question : ''} placeholder={t('toolEditor.field.questionPlaceholder')}
            onChange={(e) => patchExecute({ question: e.target.value })} />
        </FormField>
      )}
      <ParameterRowsEditor
        t={t}
        disabled={disabled}
        value={asRecord(tool.parameters)}
        onChange={(next) => props.onPatch({ parameters: next })}
        onRemove={props.onRemoveParameter}
      />
      <div className={styles.inlineField} data-control="number">
        <label htmlFor={timeoutId}>{t('param.timeoutMs')}</label>
        <TextInput id={timeoutId} type="text" inputMode="numeric" aria-label={t('toolEditor.timeoutAria')} placeholder={t('param.defaultValue')}
          data-action-hint={timeoutError ? undefined : t('toolEditor.timeout.hint')}
          aria-invalid={!!timeoutError} aria-describedby={timeoutError ? `${timeoutId}-error` : undefined}
          value={timeoutDraft ?? String(tool.timeoutMs ?? '')}
          onChange={(event) => { setTimeoutDraft(event.target.value); setTimeoutError(''); props.fieldDrafts?.set(timeoutKey, { source: String(tool.timeoutMs ?? ''), text: event.target.value, error: '' }) }}
          onBlur={() => {
            if (timeoutDraft === undefined) return
            const timeoutMs = timeoutDraft.trim() === '' ? undefined : Number(timeoutDraft)
            if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
              const error = t('toolEditor.timeout.invalid')
              setTimeoutError(error)
              props.fieldDrafts?.set(timeoutKey, { source: String(tool.timeoutMs ?? ''), text: timeoutDraft, error })
              return
            }
            props.onPatch({ timeoutMs })
            props.fieldDrafts?.delete(timeoutKey)
            setTimeoutDraft(undefined)
          }} />
        <span aria-hidden="true">{t('param.milliseconds')}</span>
        {timeoutError && <small className={styles.configFieldError} role="alert" id={`${timeoutId}-error`}>{timeoutError}</small>}
      </div>
      <ToolJsonField t={t} drafts={props.fieldDrafts} draftKey={`${id}:parameters`} label={t('toolEditor.json.advanced')} value={asRecord(tool.parameters)} onChange={(parameters) => props.onPatch({ parameters })} />
      <ToolJsonField t={t} drafts={props.fieldDrafts} draftKey={`${id}:output`} label={t('toolEditor.json.output')} value={asRecord(tool.output)} onChange={(output) => props.onPatch({
        output: Object.keys(output).length > 0 ? output : { schema: { type: 'object', additionalProperties: true } },
      })} />
    </fieldset>
  )
}
