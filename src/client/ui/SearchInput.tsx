import { forwardRef, type InputHTMLAttributes } from 'react'
import clsx from 'clsx'
import { IconSearchOutlineRegular } from './icons.tsx'
import css from './SearchInput.module.css'

export const SearchInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { inline?: boolean }>(
  function SearchInput({ inline, className, ...props }, ref) {
    return <div className={clsx(css.root, inline && css.inline)}>
      <IconSearchOutlineRegular className={css.icon} />
      <input placeholder={props['aria-label']} {...props} ref={ref} type="search" className={clsx(css.input, className)} />
    </div>
  },
)
