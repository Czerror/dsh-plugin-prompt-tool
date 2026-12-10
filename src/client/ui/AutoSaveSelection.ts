import { createContext } from 'react'

export const AutoSaveSelection = createContext<(() => void) | undefined>(undefined)
