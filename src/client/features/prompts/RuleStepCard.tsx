import { useId, type ReactNode } from 'react'
import clsx from 'clsx'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { IconAddOutlineRegular, IconChevronDownOutlineRegular, IconTrashOutlineRegular } from '../../ui/icons.tsx'
import ui from '../../ui/controls.module.css'
import css from './rules.module.css'

export interface StepCreation { active: string; select: (path: string) => void }

export function StepAdd(props: { creation: StepCreation; path: string; label: string; disabled?: boolean; children: ReactNode }): ReactNode {
  const panelId = useId(), open = props.creation.active === props.path
  return <div className={css.stepAdd}>
    <Button aria-label={props.label} data-action-hint="" className={css.stepAddToggle} disabled={props.disabled} aria-expanded={open} aria-controls={panelId}
      onClick={() => props.creation.select(open ? '' : props.path)}>
      <IconAddOutlineRegular /><IconChevronDownOutlineRegular className={clsx(ui.chevron, open && ui.chevronOpen)} />
    </Button>
    <div id={panelId} className={css.stepAddBody} hidden={!open} data-step-add={open || undefined}>
      {open && <AutoSaveSelection.Provider value={undefined}>{props.children}</AutoSaveSelection.Provider>}
    </div>
  </div>
}

export function RemoveButton(props: { label: string; disabled?: boolean; onClick: () => void }): ReactNode {
  return <Button icon data-danger data-action-hint="" aria-label={props.label} disabled={props.disabled} onClick={props.onClick}>
    <IconTrashOutlineRegular />
  </Button>
}
