import { forwardRef, type ButtonHTMLAttributes } from 'react'
import clsx from 'clsx'
import css from './primitives.module.css'

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'ghost' | 'primary' | 'outline'
  size?: 'sm' | 'md'
  icon?: boolean
}>(function Button({ variant = 'ghost', size = 'sm', icon, className, ...props }, ref) {
  return <button ref={ref} type="button" className={clsx(css.button, css[variant], css[size], icon && css.icon, className)} {...props} />
})
