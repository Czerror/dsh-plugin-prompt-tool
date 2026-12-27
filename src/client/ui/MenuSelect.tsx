import { createContext, useContext, type ReactNode } from 'react'
import type { PromptToolTranslate } from '../locales.ts'
import { CanvasChoice } from './CanvasChoice.tsx'

export interface MenuSelectOption {
  value: string
  label: string
  disabled?: boolean
  group?: string
}

export interface MenuSelectProps {
  value: string
  options: readonly MenuSelectOption[]
  onChange: (value: string) => void
  onOpen?: () => void
  ariaLabel: string
  disabled?: boolean
  placeholder?: string
  className?: string
  align?: 'start' | 'end'
  compact?: boolean
  id?: string
  'aria-labelledby'?: string
  'aria-invalid'?: boolean
  'aria-describedby'?: string
}

export const CanvasChoiceContext = createContext<PromptToolTranslate | null>(null)

export function MenuSelect(props: MenuSelectProps): ReactNode {
  const t = useContext(CanvasChoiceContext)
  if (t === null) throw new Error('MenuSelect requires CanvasChoiceContext')
  return <CanvasChoice {...props} t={t} />
}
