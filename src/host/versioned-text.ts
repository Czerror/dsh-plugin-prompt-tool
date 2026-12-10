import { atomicWriteTextFile } from './text-file.ts'

export interface VersionedTextSnapshot<T> {
  revision: string | null
  value: T
  text?: string
  mode?: number
}

export interface VersionedTextOptions<T> {
  file: string
  expectedRevision: string | null
  read: () => VersionedTextSnapshot<T>
  prepare: (value: T) => string | undefined
  recheck?: (value: T) => void
  conflict: () => Error
  mkdir?: boolean
}

export interface VersionedTextResult {
  changed: boolean
  text?: string
}

export function replaceVersionedText<T>(options: VersionedTextOptions<T>): VersionedTextResult {
  const current = options.read()
  if (options.expectedRevision !== current.revision) throw options.conflict()
  const text = options.prepare(current.value)
  if (text === undefined) return { changed: false }
  if (current.text !== undefined && text === current.text) return { changed: false }
  atomicWriteTextFile(options.file, text, {
    ...(options.mkdir === true ? { mkdir: true } : {}),
    ...(current.mode === undefined ? {} : { mode: current.mode }),
    beforeReplace: () => {
      const again = options.read()
      if (again.revision !== current.revision) throw options.conflict()
      options.recheck?.(again.value)
    },
  })
  return { changed: true, text }
}
