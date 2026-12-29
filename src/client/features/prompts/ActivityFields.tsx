import { useMemo, type ReactNode } from 'react'
import { BUILTIN_ACTIVITY_STATES } from '../../../shared/session-activities.ts'
import { soulPermissionValue, type RuleAction, type RuleCondition, type RuleNode } from '../../../shared/rules.ts'
import type { RuleEntry } from '../../data/rule-drafts.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { FormField } from '../../ui/FormField.tsx'
import { MenuSelect, type MenuSelectOption } from '../../ui/MenuSelect.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { TagInput } from '../../ui/TagInput.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { isActionNode, isBranchNode, nodeList } from './rule-steps.ts'
import { permissionLabel, permissionOptions, ruleFieldOptions, triggerLabel } from './rule-labels.ts'
import css from './rules.module.css'
import ui from '../../ui/controls.module.css'

type Fields = Record<string, unknown>
type Props<T extends Fields> = { t: PromptToolTranslate; value: T; disabled?: boolean; onChange: (value: T) => void }
type ActivityProps<T extends Fields> = Props<T> & { options?: Record<string, string[]> }
const unbind = { variable: undefined, variableScope: undefined, op: undefined, value: undefined, exposeValue: undefined }

function choices<T extends Fields>(props: ActivityProps<T>, field: string) {
  return ruleFieldOptions(props.t, 'activity', field, props.options) ?? []
}

function patch<T extends Fields>({ value, onChange }: Props<T>, changes: Fields): void {
  const next = { ...value, ...changes }
  for (const key in changes) if (changes[key] === undefined) delete next[key]
  onChange(next)
}

function select<T extends Fields>(props: Props<T>, key: string, current: string, options: MenuSelectOption[], change = (next: string) => patch(props, { [key]: next })): ReactNode {
  const label = triggerLabel(props.t, key)
  return <FormField key={key} className={css.fieldRow} label={label}>
    <MenuSelect compact ariaLabel={label} disabled={props.disabled} value={current} options={options} onChange={change} />
  </FormField>
}

function input<T extends Fields>(props: Props<T>, key: string, hint?: string, label = triggerLabel(props.t, key)): ReactNode {
  return <FormField className={css.fieldRow} label={label} hint={hint}>
    <TextInput readOnly={props.disabled} spellCheck={false} value={String(props.value[key] ?? '')} onChange={event => {
      const text = event.currentTarget.value
      if (!text && key === 'variable') patch(props, unbind)
      else patch(props, { [key]: text || key === 'value' ? text : undefined })
    }} />
  </FormField>
}

export function SoulPermissionFields(props: Props<RuleAction>): ReactNode {
  const { t, value } = props
  return <div className={css.fields}>
    <p className={ui.configFieldHint}>{t('activity.permissionHint')}</p>
    {Object.entries(permissionOptions).map(([key, choices]) => {
      const current = soulPermissionValue(value, key)
      const options = [{ value: '', label: t('activity.unset') }, ...choices.map(item => ({
        value: String(item), label: permissionLabel(t, item),
      }))]
      return select(props, key, String(current ?? ''), options, next => {
        patch(props, {
          ...(key === 'assist' ? { autoAssist: undefined } : {}),
          [key]: choices.find(choice => String(choice) === next),
        })
      })
    })}
  </div>
}

function strings(value: unknown): string[] {
  return typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
}

function comparison<T extends Fields>(props: ActivityProps<T>, binding: boolean): ReactNode {
  const { t, value, disabled } = props
  const current = String(value.op ?? (binding ? 'present' : value.value === undefined ? '' : 'eq'))
  const options = choices(props, 'op')
  if (!binding) options.unshift({ value: '', label: t('activity.noOp') })
  return <>
    {select(props, 'op', current, options, next => {
      const values = strings(value.value)
      patch(props, { op: next || undefined, value: !next || next === 'present' ? undefined
        : next === 'in' ? values : values[0] ?? '' })
    })}
    {current === 'in' ? <TagInput label={t('triggers.label.value')} value={strings(value.value)} disabled={disabled}
      placeholder={t('rules.tokens.placeholder')} removeLabel={tag => t('rules.tokens.remove', { tag })}
      onChange={next => patch(props, { value: next })} />
      : current && current !== 'present' && input(props, 'value')}
  </>
}

function moduleActivities(entries: readonly RuleEntry[]) {
  const activities = new Map<string, Set<string>>()
  function collect(nodes: RuleNode[]) {
    for (const item of nodes) {
      if (isBranchNode(item)) {
        collect(nodeList(item.then))
        collect(nodeList(item.else))
      } else if (isActionNode(item) && item.kind === 'activity' && item.operation !== 'clear' && typeof item.activityId === 'string'
        && item.activityId && !Object.hasOwn(BUILTIN_ACTIVITY_STATES, item.activityId)) {
        const states = activities.get(item.activityId) ?? new Set<string>()
        if (typeof item.state === 'string') states.add(item.state)
        activities.set(item.activityId, states)
      }
    }
  }
  for (const entry of entries) if (!entry.deleted) {
    collect(nodeList(entry.value.then))
    collect(nodeList(entry.value.else))
  }
  return activities
}

export function ActivityConditionFields(props: ActivityProps<RuleCondition> & { moduleId: string; entries: readonly RuleEntry[] }): ReactNode {
  const { t, value, disabled } = props
  const source = value.moduleId
  const local = !source || source === '*' || source === props.moduleId
  const activities = useMemo(() => moduleActivities(local ? props.entries : []), [local, props.entries])
  const ids = strings(value.activityId)
  const states = new Set<string>()
  const options: MenuSelectOption[] = []
  for (const [id, available] of Object.entries(BUILTIN_ACTIVITY_STATES)) {
    const name = triggerLabel(t, id)
    options.push({ value: id, label: name + ' · ' + id, group: t('activity.builtin') })
    if (!ids.length || ids.includes(id)) for (const state of available) states.add(state)
  }
  for (const [id, available] of activities) {
    options.push({ value: id, label: id, group: t('activity.moduleActivities') })
    if (!ids.length || ids.includes(id)) for (const state of available) states.add(state)
  }
  const update = (field: string, next: string[]) => patch(props, { [field]: next.length > 1 ? next : next[0] })
  function tags(key: 'activityId' | 'state', available: MenuSelectOption[]) {
    const selected = strings(value[key])
    const label = t(key === 'activityId' ? 'activity.pick' : 'activity.pickState')
    return <div className={css.inspectorFields}>
      <TagInput label={triggerLabel(t, key)} value={selected} disabled={disabled} placeholder={t('activity.custom')}
        removeLabel={tag => t('rules.tokens.remove', { tag })} onChange={next => update(key, next)} />
      {available.length > 0 && <MenuSelect compact disabled={disabled} value="" ariaLabel={label} placeholder={label}
        options={available.map(option => ({ ...option, disabled: selected.includes(option.value) }))}
        onChange={id => update(key, [...selected, id])} />}
    </div>
  }
  const selected = strings(value.status)
  return <div className={css.fields}>
    {input(props, 'moduleId', t('activity.sourceHint'))}
    {tags('activityId', options)}
    {tags('state', [...states].map(state => ({ value: state, label: state, group: t('triggers.label.state') })))}
    <fieldset className={css.inspectorGroup}><legend>{t('triggers.label.status')}</legend>
      <div className={css.activityStatuses}>{choices(props, 'status').map(({ value: status, label }) => <label key={status} className={css.surfaceSwitchRow}>
        <input type="checkbox" disabled={disabled} checked={selected.includes(status)}
          onChange={event => update('status', event.target.checked ? [...selected, status] : selected.filter(item => item !== status))} />
        <span>{label}</span>
      </label>)}</div>
    </fieldset>
    {select(props, 'match', String(value.match ?? 'any'), choices(props, 'match'))}
    {comparison(props, false)}
    <p className={ui.configFieldHint}>{t('activity.readHint')} <code>{'{{runtime.get::activity.self.bond.score.value}}'}</code></p>
  </div>
}

export function ActivityActionFields(props: ActivityProps<RuleAction>): ReactNode {
  const { t, value, disabled } = props
  const clear = value.operation === 'clear'
  const expose = t('triggers.label.exposeValue')
  return <div className={css.fields}>
    {select(props, 'operation', clear ? 'clear' : 'set', choices(props, 'operation'), operation => patch(props, operation === 'clear'
      ? { ...unbind, operation, name: undefined, label: undefined, status: undefined }
      : { operation }))}
    {select(props, 'scope', String(value.scope ?? 'session'), choices(props, 'scope'))}
    {input(props, 'activityId', clear ? undefined : t('activity.setHint'))}
    {input(props, 'state', clear ? t('activity.clearHint') : undefined)}
    {!clear && <>
      {input(props, 'name', undefined, t('activity.name'))}
      {input(props, 'label')}
      {select(props, 'status', String(value.status ?? 'attention'), choices(props, 'status'))}
      {input(props, 'variable', t('activity.variableHint'), t('activity.variable'))}
      {!!value.variable && <>
        {select(props, 'variableScope', String(value.variableScope ?? 'module'), choices(props, 'variableScope'))}
        {comparison(props, true)}
        <div className={css.surfaceSwitchRow}><span>{expose}</span><Switch label={expose} disabled={disabled}
          checked={value.exposeValue === true} onChange={next => patch(props, { exposeValue: next })} /></div>
      </>}
    </>}
  </div>
}
