import { Children, useId, useState, type ReactNode } from 'react'
import { isEventInjection, isRuntimeEvent, MAX_ASSISTED_INPUT_TARGET, type RuleAction, type RuleCondition, type RuleEditorMeta } from '../../../shared/rules.ts'
import type { RuleEntry } from '../../data/rule-drafts.ts'
import { ActivityConditionFields } from './ActivityFields.tsx'
import { conditionFields, injectionStrategies } from '../../data/rule-execution-point.ts'
import { cleared, type FieldDraft } from '../../data/workspace-drafts.ts'
import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import type { EngineMeta } from '../../prompt-tool-types.ts'
import { FormField } from '../../ui/FormField.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { Button } from '../../ui/Button.tsx'
import { IconAddOutlineRegular, IconChevronDownOutlineRegular } from '../../ui/icons.tsx'
import { TagInput } from '../../ui/TagInput.tsx'
import { TriggerJsonField, asTriggerRecord } from './RuleJsonField.tsx'
import { hostCapabilityLabel, triggerLabel, ruleFieldOptions } from './rule-labels.ts'
import { StepAdd, type StepCreation } from './RuleStepCard.tsx'
import { LAYER_LABEL_KEYS, STRATEGY_LABEL_KEYS, POSITION_LABEL_KEYS, AUDIENCE_LABEL_KEYS, MODEL_SCOPE_LABEL_KEYS, SUBJECT_LABEL_KEYS, MERGE_MODE_LABEL_KEYS, DEDUPE_LABEL_KEYS, PROMOTION_LABEL_KEYS, ROLE_LABEL_KEYS, FILL_LABEL_KEYS, translateLabel } from './prompt-config-policy.ts'
import ui from '../../ui/controls.module.css'
import css from './rules.module.css'

export interface FieldContext { t: PromptToolTranslate; fields: Map<string, FieldDraft>; fieldKey: string; disabled?: boolean; engineMeta?: EngineMeta; meta?: RuleEditorMeta; onDraft: () => void }
const FIELD_LABELS: Record<string, PromptToolLocaleKey> = { layer: 'form.layer.label', strategy: 'form.strategy.label', position: 'form.position.label', audience: 'form.audience.label', modelScope: 'form.modelScope.label', subject: 'form.subject.label', mergeMode: 'form.merge.label', dedupe: 'form.dedupe.label', promotion: 'form.promotion.label', role: 'form.role.label', fill: 'form.fill.label', order: 'form.order.label',
  action: 'rules.actionField.action', decision: 'rules.actionField.decision' }
const INJECTION_PLACEMENT = new Set(['layer', 'position', 'mergeMode', 'role', 'order', 'subject', 'audience', 'dedupe'])
export { cleared } from '../../data/workspace-drafts.ts'
function moveConditionDrafts(fields: Map<string, FieldDraft>, from: string, to: string): void {
  const values = [...fields].filter(([key]) => key === from || key.startsWith(from + ':'))
  cleared(fields, from)
  for (const [key, value] of values) fields.set(to + key.slice(from.length), value)
}

export function appendCondition(fields: Map<string, FieldDraft>, path: string, current: RuleCondition | undefined, next: RuleCondition): RuleCondition {
  if (current === undefined) return next
  const kind = Object.keys(current)[0]
  if ((kind === 'all' || kind === 'any' || kind === 'notAny') && Array.isArray(current[kind])) {
    return { ...current, [kind]: [...current[kind], next] }
  }
  moveConditionDrafts(fields, path, path + ':all:0')
  return { all: [current, next] }
}

export function removeConditionDraft(fields: Map<string, FieldDraft>, prefix: string, index: number): void {
  const retained = [...fields]
  cleared(fields, prefix)
  for (const [key, value] of retained) {
    if (!key.startsWith(prefix + ':')) continue
    const tail = key.slice(prefix.length + 1), separator = tail.indexOf(':')
    const part = separator < 0 ? tail : tail.slice(0, separator), at = Number(part)
    if (!/^\d+$/.test(part) || at < index) fields.set(key, value)
    else if (at > index) fields.set(prefix + ':' + (at - 1) + (separator < 0 ? '' : tail.slice(separator)), value)
  }
}

function PromptText({ t, label, text, error, readOnly, onChange, expanded }: {
  t: PromptToolTranslate; label: string; text: string; error?: string; readOnly?: boolean; onChange: (text: string) => void; expanded?: boolean
}): ReactNode {
  const errorId = useId()
  // 仅在打开节点时判断，输入或粘贴长内容不能收起正在编辑的字段。
  const [open, setOpen] = useState(() => expanded || text.length <= 120 && text.split('\n', 7).length <= 6)
  return <><details className={`${ui.foldCard} ${css.inspectorPrompt}`} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <IconChevronDownOutlineRegular className={ui.chevron} />{label}
      <span>{t('card.instructionLength', { count: text.length })}</span>
    </summary>
    <div><textarea className={ui.configTextarea} aria-label={label} rows={3} readOnly={readOnly}
      aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
      value={text} onChange={event => onChange(event.currentTarget.value)} /></div>
  </details>
  {error && <p className={ui.configFieldError} id={errorId} role="alert">{error}</p>}</>
}

const isMemoryTask = (action: Record<string, unknown>) => action.task === 'memory-organize' && action.inputVariable === undefined

export function DispatchFields(props: FieldContext & { value: RuleAction; fieldOptions?: Record<string, string[]>; onChange: (value: RuleAction) => void }): ReactNode {
  const { t, value, fieldKey, fields, disabled } = props
  const organize = isMemoryTask(value)
  const typeLabel = t('triggers.label.taskType')
  const change = (next: Record<string, unknown>) => {
    if (next.trigger === 'manual') {
      delete next.assistedInputTarget
      fields.delete(fieldKey + ':assistedInputTarget')
    }
    for (const name of ['text', 'task', 'inputVariable', 'outputVariable']) {
      const path = fieldKey + ':' + name
      const text = String(next[name] ?? '')
      const error = name === 'text' ? !text.trim() && t('triggers.hint.requiredPrompt')
        : isMemoryTask(next) ? undefined
          : name === 'task' && text === 'memory-organize' ? t('triggers.hint.reservedTask')
            : (!text || text.trim() !== text) && t('triggers.hint.requiredName')
      if (error) fields.set(path, { source: '', text, error })
      else fields.delete(path)
    }
    props.onChange({ ...next, id: value.id, kind: value.kind })
  }
  const defaults = { ...organize ? {} : { task: '', inputVariable: '', outputVariable: '' },
    trigger: 'turn-end', ...value.trigger === 'manual' ? {} : { assistedInputTarget: undefined } }
  return <div className={css.fields}>
    <PromptText expanded t={t} label={t('triggers.label.dispatchPrompt')} text={String(value.text ?? '')} readOnly={disabled}
      error={fields.get(fieldKey + ':text')?.error} onChange={text => change({ ...value, text })} />
    <FormField className={css.fieldRow} label={typeLabel}>
      <MenuSelect compact ariaLabel={typeLabel} value={organize ? 'memory-organize' : 'variable'} disabled={disabled}
        options={[{ value: 'variable', label: t('variables.title') }, { value: 'memory-organize', label: t('triggers.option.memory-organize') }]}
        onChange={type => {
          const next = { ...value }
          delete next.trigger
          if (type === 'memory-organize') {
            next.task = type
            delete next.inputVariable
            delete next.outputVariable
          } else Object.assign(next, { task: '', inputVariable: '', outputVariable: '' })
          change(next)
        }} />
    </FormField>
    <RuleParameterFields {...props} defaults={defaults} omit={['kind', 'id', 'text', ...organize ? ['task'] : []]}
      fieldOptions={{ trigger: props.fieldOptions?.trigger?.filter(item => item !== (organize ? 'interval' : 'manual')) ?? [] }} onChange={change} />
  </div>
}

export function RuleParameterFields(props: FieldContext & { value: Record<string, unknown>; defaults?: Record<string, unknown>; fieldOptions?: Record<string, string[]>; omit?: string[]; configOmit?: string[]; depth?: number; injectionGroup?: 'config' | 'params'; requestPatch?: boolean; hostCapability?: unknown; onChange: (value: Record<string, unknown>) => void }): ReactNode {
  const { t } = props
  const injectionConfig = props.injectionGroup === 'config'
  const auxiliary = props.value.kind === 'auxiliary-dispatch'
  const row = props.injectionGroup || auxiliary ? css.fieldRow : undefined
  const layer = props.value.layer ?? props.defaults?.layer
  const endActions = injectionConfig && layer === 'subagent-end'
    ? props.engineMeta?.layerContracts['subagent-end']?.params.action?.values : undefined
  const placeholder = injectionConfig && props.value.strategy === 'placeholder'
  const paramDefaults = endActions ? { action: 'observe' }
    : injectionConfig && props.value.strategy === 'context-activation' ? { keys: [], constant: false }
      : placeholder && props.value.fill === 'tool-catalog' ? { action: '' } : undefined
  const event = isRuntimeEvent(props.value.kind)
  const fields = { ...(event ? { text: '', maxPerTurn: undefined } : props.defaults), ...props.value }
  if (placeholder) fields.fill ??= ''
  if (paramDefaults) fields.params ??= {}
  const values = Object.entries(fields).filter(([key]) => !props.omit?.includes(key))
  const renderField = ([key, mergedValue]: [string, unknown]): ReactNode => {
    if (key === 'text' && props.value.kind === 'tool-result' && fields.action !== 'replace' && fields.action !== 'block') return null
    if (key === 'text' && props.value.kind === 'stream-output' && fields.mode === 'pass') return null
    if (key === 'reason' && props.value.kind === 'tool-gate' && fields.decision === 'allow') return null
    const readLimitField = props.hostCapability === 'file-read-limits' && ['maxLineLength', 'maxBytes', 'limit'].includes(key)
    const delegationLimitField = props.hostCapability === 'delegation-limits' && ['maxDepth', 'askTimeout'].includes(key)
    const value = readLimitField || delegationLimitField ? props.value[key] : mergedValue
    const fieldKey = props.fieldKey + ':' + key
    const label = readLimitField ? t(key === 'maxLineLength' ? 'triggers.label.readMaxLineLength' : key === 'maxBytes' ? 'triggers.label.readMaxBytes' : 'triggers.label.readLimit')
      : props.value.kind === 'host-control' && key === 'value' ? hostCapabilityLabel(t, props.value.capability)
      : props.hostCapability === 'tool.call.annotation' && key === 'label' ? t('triggers.label.annotationLabel')
      : props.hostCapability === 'permission.confirmation.content' && key === 'preset' ? t('triggers.label.permissionPreset')
      : props.hostCapability === 'permission.confirmation.content' && key === 'text' ? t('triggers.label.permissionText')
      : key === 'kind' && props.fieldKey.endsWith(':autoReview') ? t('triggers.label.reviewKind')
      : key === 'present' && props.fieldKey.endsWith(':admitting') ? t('triggers.label.admittingPresent')
      : key === 'action' && props.injectionGroup === 'params' ? t(props.fieldOptions?.action ? 'triggers.label.eventAction' : 'triggers.label.catalogAction')
      : props.value.kind === 'subagent-params' && key === 'tool' ? t('triggers.label.delegationTool')
      : props.value.kind === 'subagent-params' && key === 'provider' ? t('triggers.label.delegationProvider')
      : key === 'action' && props.fieldKey.endsWith(':anchor:after') ? t('triggers.label.afterAction')
      : FIELD_LABELS[key] === undefined ? triggerLabel(t, key) : t(FIELD_LABELS[key])
    const patch = (next: unknown): void => {
      const updated = { ...props.value }
      if (next === undefined) delete updated[key]; else updated[key] = next
      if (injectionConfig && key === 'strategy') {
        const params = { ...asTriggerRecord(updated.params) }
        if (next === 'context-activation') {
          params.activation ??= { scan: 'batch' }
          updated.params = params
        } else if (params.activation !== undefined) {
          delete params.activation
          cleared(props.fields, props.fieldKey + ':params:activation')
          if (Object.keys(params).length) updated.params = params
          else delete updated.params
        }
        if (next !== 'placeholder') delete updated.fill
      }
      if (injectionConfig && (key === 'strategy' || key === 'fill' || key === 'params')) {
        const fill = updated.strategy === 'placeholder' ? updated.fill : undefined
        const missingFill = updated.strategy === 'placeholder' && !fill
        const missingAction = fill === 'tool-catalog' && !String(asTriggerRecord(updated.params).action ?? '').trim()
        const path = props.fieldKey + ':fill'
        if (missingFill || missingAction) props.fields.set(path, { source: '', text: '', error: t(missingFill ? 'triggers.hint.requiredFill' : 'triggers.hint.catalogAction') })
        else props.fields.delete(path)
      }
      if (key === 'op' && props.fieldKey.endsWith(':variable')) {
        cleared(props.fields, props.fieldKey + ':value')
        if (next === 'present' || next === 'absent') delete updated.value
        else if (next === 'in') updated.value = typeof updated.value === 'string' ? [updated.value] : []
        else if (Array.isArray(updated.value)) updated.value = updated.value[0] ?? ''
        else updated.value ??= ''
      }
      if (key === 'action' && props.value.kind === 'tool-result') {
        if (next === 'edit-text') {
          delete updated.text
          cleared(props.fields, props.fieldKey + ':text')
          if (!Array.isArray(updated.edits) || updated.edits.length === 0) updated.edits = [{ region: 'web-notice', match: '', text: '' }]
        } else {
          delete updated.edits
          cleared(props.fields, props.fieldKey + ':edits')
          if ((next === 'replace' || next === 'block') && updated.text === undefined) updated.text = ''
        }
      }
      props.onChange(updated)
    }
    if (props.requestPatch && ['provider', 'model', 'reasoningEffort'].includes(key)) return null
    const options = key === 'waterfallPosition' && props.meta ? { waterfallPosition: props.meta.waterfallPositions } : props.fieldOptions
    const choices = ruleFieldOptions(t, String(props.value.id === undefined ? props.fieldKey.split(':').at(-1) ?? '' : props.value.kind ?? ''), key, options)
    if (choices !== undefined && typeof value === 'string') return <FormField key={key} className={auxiliary ? css.fieldRow : undefined} label={label}><MenuSelect compact ariaLabel={label} value={value} disabled={props.disabled}
      options={choices.some(option => option.value === value) ? choices : [...choices, { value, label: value }]} onChange={patch} /></FormField>
    const layerOptions = props.fieldKey.endsWith(':config') ? props.engineMeta?.injectionLayers : props.engineMeta?.layers
    const enums = key === 'layer' ? layerOptions : key === 'strategy' && props.engineMeta
      ? injectionStrategies(layer, props.engineMeta, value)
      : key === 'position' ? props.engineMeta?.positions : key === 'audience' ? ['', ...(props.engineMeta?.audienceModes ?? [])]
        : key === 'modelScope' ? props.engineMeta?.modelScopes : key === 'subject' ? props.engineMeta?.subjects
          : key === 'mergeMode' ? props.engineMeta?.mergeModes : key === 'dedupe' ? props.engineMeta?.dedupes
            : key === 'promotion' ? props.engineMeta?.promotions
              : key === 'role' ? props.engineMeta?.roles : key === 'fill' ? props.engineMeta?.fills.filter(fill => fill !== 'memory-context-changes' || layer === 'pre-step') : undefined
    const labels = key === 'layer' ? LAYER_LABEL_KEYS : key === 'strategy' ? STRATEGY_LABEL_KEYS : key === 'position' ? POSITION_LABEL_KEYS
      : key === 'modelScope' ? MODEL_SCOPE_LABEL_KEYS : key === 'subject' ? SUBJECT_LABEL_KEYS
        : key === 'mergeMode' ? MERGE_MODE_LABEL_KEYS : key === 'dedupe' ? DEDUPE_LABEL_KEYS : key === 'promotion' ? PROMOTION_LABEL_KEYS
          : key === 'role' ? ROLE_LABEL_KEYS : key === 'fill' ? FILL_LABEL_KEYS : AUDIENCE_LABEL_KEYS
    if (enums !== undefined && typeof value === 'string') {
      const options = [...new Set([...enums, value])].map(item => ({ value: item, label: translateLabel(t, labels, item) }))
      return <FormField key={key} className={row} label={label} error={props.fields.get(fieldKey)?.error}
        hint={key === 'audience' ? t('form.audience.hint') : undefined} hintMode="tooltip">
        {injectionConfig && options.length === 1 ? <output>{options[0]!.label}</output>
          : <MenuSelect compact ariaLabel={label} className={css.control} value={value} disabled={props.disabled}
            options={options} onChange={next => patch(key === 'audience' && next === '' ? undefined : next)} />}
      </FormField>
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if ((props.depth ?? 0) >= 2) return <div key={key} className={css.full}><TriggerJsonField {...props} value={value} shape="object" fieldKey={fieldKey} label={label} onChange={patch} /></div>
      const params = injectionConfig && key === 'params'
      return <div key={key} className={css.parameterGroup} role={params ? 'group' : undefined} aria-label={params ? label : undefined}>
        {key !== 'config' && !params && <h5>{label}</h5>}
        <div className={css.fields}><RuleParameterFields {...props}
          requestPatch={props.value.kind === 'request-params' && (key === 'patch' || key === 'unset')}
          injectionGroup={params ? 'params' : props.value.kind === 'inject-text' && key === 'config' ? 'config' : undefined}
          hostCapability={props.value.kind === 'host-control' && key === 'value' ? props.value.capability : undefined}
          depth={(props.depth ?? 0) + 1} omit={key === 'config' ? props.configOmit : undefined} fieldKey={fieldKey}
          value={asTriggerRecord(value)} defaults={params && paramDefaults ? paramDefaults : asTriggerRecord(props.defaults?.[key])}
          fieldOptions={params && endActions ? { action: [...endActions] } : undefined} onChange={patch} /></div>
      </div>
    }
    if (Array.isArray(value) && (key === 'match' || key === 'edits' && props.value.kind === 'tool-result' || !value.every(item => typeof item === 'string'))) return <div key={key} className={css.full}><TriggerJsonField {...props} value={value} shape="array" fieldKey={fieldKey} label={label} onChange={patch} /></div>
    if (Array.isArray(value)) return <div key={key} className={css.full}><TagInput label={label} value={value} disabled={props.disabled}
      placeholder={t('rules.tokens.placeholder')} removeLabel={tag => t('rules.tokens.remove', { tag })} onChange={patch} /></div>
    if (typeof value === 'boolean') {
      const toggle = <div key={key} className={css.toggle}><span>{label}</span><span className={css.switchLine}>
        <Switch label={label} checked={value} disabled={props.disabled} onChange={patch} />
      </span></div>
      if (props.injectionGroup === 'params' && (key === 'complete' || key === 'suppressRuntimeContext')) {
        return <HintTooltip key={key} label={t(key === 'complete' ? 'strategyParam.complete.hint' : 'strategyParam.suppressRuntimeContext.hint')}>{toggle}</HintTooltip>
      }
      return toggle
    }
    const fallbackNumber = key === 'fallbackAfter' && props.fieldKey.endsWith(':anchor')
    const textLength = ['minChars', 'maxChars'].includes(key) && props.fieldKey.endsWith(':text')
    const inputTarget = auxiliary && key === 'assistedInputTarget'
    const turnLimit = event && key === 'maxPerTurn'
    const positiveInteger = turnLimit || inputTarget || readLimitField || key === 'maxPromoteSteps' || key === 'maxTokens'
    const delegationDepth = key === 'maxDepth'
    const countBound = props.fieldKey.endsWith(':count') && ['min', 'max', 'every'].includes(key)
    const optionalNumber = turnLimit || inputTarget || countBound || readLimitField || delegationLimitField || props.requestPatch && ['temperature', 'maxTokens'].includes(key)
    if (typeof value === 'number' || optionalNumber) {
      const retained = props.fields.get(fieldKey)
      const draft = retained && (retained.error || retained.text !== retained.source || retained.text === String(value ?? '') || typeof value === 'number' && Number(retained.text) === value) ? retained : undefined
      const hint = turnLimit && isEventInjection(props.value.kind) ? t('triggers.hint.injectLimit')
        : readLimitField ? t(key === 'maxLineLength' ? 'triggers.hint.readMaxLineLength' : key === 'maxBytes' ? 'triggers.hint.readMaxBytes' : 'triggers.hint.readLimit') : undefined
      return <FormField key={key} className={row} label={label} hint={hint} hintMode={readLimitField ? 'tooltip' : undefined} error={draft?.error}>
        <TextInput aria-label={label} inputMode="decimal" placeholder={inputTarget ? t('param.inheritPresetDefault') : undefined} readOnly={props.disabled} value={draft?.text ?? String(value ?? '')} onChange={event => {
          const text = event.target.value, empty = text.trim() === '', number = Number(text)
          const valid = optionalNumber && empty || !empty && Number.isFinite(number)
            && (!countBound || Number.isSafeInteger(number) && number >= (key === 'every' ? 1 : 0))
            && (!fallbackNumber || Number.isInteger(number) && number > 0)
            && (!textLength || Number.isSafeInteger(number) && number >= 0)
            && (!positiveInteger || Number.isSafeInteger(number) && number > 0)
            && (!inputTarget || number <= MAX_ASSISTED_INPUT_TARGET)
            && (!delegationDepth || Number.isSafeInteger(number) && number >= 0)
            && (!(delegationLimitField && key === 'askTimeout') || Number.isInteger(number) && number >= 1 && number <= 2147483)
          const error = valid ? '' : inputTarget ? t('triggers.hint.assistedInputTarget', { max: MAX_ASSISTED_INPUT_TARGET }) : t('triggers.number')
          props.fields.set(fieldKey, { source: valid ? text : String(value ?? ''), text, error })
          if (valid) patch(empty ? undefined : number)
          props.onDraft()
        }} />
      </FormField>
    }
    const multiline = ['text', 'prompt', 'prefix', 'suffix', 'template', 'description', 'instructionHint'].includes(key)
    const text = String(value ?? '')
    if (injectionConfig && key === 'text') return <PromptText key={key} t={t} label={t('form.text.label')} text={text} readOnly={props.disabled} onChange={patch} />
    return <FormField key={key} className={multiline ? css.full : row} label={label}
      error={auxiliary ? props.fields.get(fieldKey)?.error
        : key === 'text' && event && !text.trim() ? t('triggers.hint.requiredText') : undefined}
      hint={key === 'key' && props.fieldKey.endsWith(':variable') && props.value.scope === 'runtime' ? t('activity.runtimeHint') : undefined}>
      {multiline ? <textarea className={ui.configTextarea} aria-label={label} rows={3} readOnly={props.disabled} value={text} onChange={event => patch(event.target.value)} />
        : <TextInput aria-label={label} readOnly={props.disabled} value={text} onChange={event => patch(event.target.value)} />}
    </FormField>
  }
  if (!injectionConfig) return values.map(renderField)
  const placement = values.filter(([key]) => INJECTION_PLACEMENT.has(key))
  const content = values.filter(([key]) => !INJECTION_PLACEMENT.has(key))
  const textIndex = content.findIndex(([key]) => key === 'text')
  if (textIndex > 0) content.unshift(...content.splice(textIndex, 1))
  return <>
    {content.length > 0 && <fieldset className={`${css.inspectorGroup} ${css.fields}`} aria-label={t('form.section.content')}>{content.map(renderField)}</fieldset>}
    {placement.length > 0 && <fieldset className={`${css.inspectorGroup} ${css.fields}`}><legend>{t('rules.injectionPlacement')}</legend>{placement.map(renderField)}</fieldset>}
  </>
}
export function RuleConditionFields(props: FieldContext & { entries: readonly RuleEntry[]; moduleId: string; creation: StepCreation; value: RuleCondition | undefined; meta: RuleEditorMeta; required: boolean; nested?: boolean; childrenLinks?: ReactNode; onChange: (value: RuleCondition | undefined) => void }): ReactNode {
  const { t, value, meta } = props
  const [addKind, setAddKind] = useState('')
  const keys = Object.keys(value ?? {}), kind = keys[0] ?? '', entry = meta.predicates.find(item => item.kind === kind)
  const invalid = value !== undefined && (keys.length !== 1 || entry === undefined)
  if (invalid) return <div className={css.full}><p role="note">{t('rules.unknown')}</p><TriggerJsonField {...props} value={value} shape="object" label={t('triggers.conditionJson')} onChange={next => props.onChange(asTriggerRecord(next))} /></div>
  const children = kind === 'not' ? [asTriggerRecord(value?.not)] : Array.isArray(value?.[kind]) ? value[kind] as RuleCondition[] : []
  const composite = meta.composites.includes(kind)
  const first = meta.predicates.find(item => !meta.composites.includes(item.kind))
  const selected = meta.predicates.find(item => item.kind === addKind) ?? first
  const add = kind !== 'not' && (composite || !props.nested && value !== undefined) && <StepAdd
    creation={props.creation} path={props.fieldKey} label={t('configList.create')} disabled={props.disabled}>
    <FormField label={t('rules.steps.addConditionType')}>
      <MenuSelect ariaLabel={t('rules.steps.addConditionType')} value={selected?.kind ?? ''} disabled={props.disabled || selected === undefined}
        options={meta.predicates.map(item => ({ value: item.kind, label: triggerLabel(t, item.kind) }))} onChange={setAddKind} />
    </FormField>
    <Button icon data-action-hint="" variant="primary" className={css.stepAddSubmit} aria-label={t('rules.addCondition')} disabled={props.disabled || selected === undefined} onClick={() => {
      if (!selected || value === undefined) return
      props.onChange(appendCondition(props.fields, props.fieldKey, value, structuredClone(selected.example)))
    }}><IconAddOutlineRegular /></Button>
  </StepAdd>
  const selectKind = (next: string): void => {
    if (value !== undefined && meta.composites.includes(next)) {
      if (next === 'not') {
        moveConditionDrafts(props.fields, props.fieldKey, props.fieldKey + ':not:0')
        props.onChange({ not: value })
      } else if (composite) {
        moveConditionDrafts(props.fields, props.fieldKey + ':' + kind, props.fieldKey + ':' + next)
        props.onChange({ [next]: children })
      } else {
        moveConditionDrafts(props.fields, props.fieldKey, props.fieldKey + ':' + next + ':0')
        props.onChange({ [next]: [value] })
      }
      return
    }
    cleared(props.fields, props.fieldKey)
    const selected = meta.predicates.find(item => item.kind === next)
    props.onChange(selected === undefined ? undefined : structuredClone(selected.example))
  }
  return <div className={css.condition} data-rule-condition={props.fieldKey}>
    <FormField className={css.fieldRow} label={t('triggers.conditionType')}><MenuSelect compact className={css.control} ariaLabel={t('triggers.conditionType')} value={kind} disabled={props.disabled}
      options={[{ value: '', label: t('triggers.unconditional'), disabled: props.required }, ...meta.predicates.map(item => ({ value: item.kind, label: triggerLabel(t, item.kind) }))]}
      onChange={selectKind} /></FormField>
    {composite ? <div className={css.conditionChildren} data-dense={Children.count(props.childrenLinks) > 32 || undefined}>{props.childrenLinks}</div>
      : kind === 'activity' ? <ActivityConditionFields t={t} options={entry?.options} moduleId={props.moduleId} entries={props.entries} disabled={props.disabled}
        value={asTriggerRecord(value?.activity)} onChange={activity => props.onChange({ activity })} />
      : entry && <div className={css.fields}>
      {(kind === 'anchor' ? ['after', 'fallbackAfter'] : kind === 'text' ? ['minChars', 'maxChars'] : []).map(key => {
        const parameters = asTriggerRecord(value?.[kind]), present = Object.hasOwn(parameters, key)
        return <div key={key} className={css.toggle}><span>{triggerLabel(t, key)}</span><Switch label={triggerLabel(t, key)} checked={present} disabled={props.disabled} onChange={enabled => {
          const next = { ...parameters }
          if (enabled) next[key] = key === 'after' ? { action: '' } : key === 'fallbackAfter' ? 1 : 0
          else { delete next[key]; cleared(props.fields, props.fieldKey + ':' + kind + ':' + key) }
          props.onChange({ ...value, [kind]: next })
        }} /></div>
      })}
      <RuleParameterFields {...props} value={asTriggerRecord(value?.[kind])} defaults={conditionFields(entry, {})} fieldOptions={entry.options} fieldKey={props.fieldKey + ':' + kind} onChange={next => props.onChange({ ...value, [kind]: next })} />
    </div>}
    {add}
  </div>
}
