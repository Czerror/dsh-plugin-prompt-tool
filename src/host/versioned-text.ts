import { atomicWriteTextFile } from './text-file.ts'

export function replaceVersionedText<T extends { revision: string | null; mode?: number }>(options: {
  file: string
  text: string
  expectedRevision: string | null
  read: () => T
  recheck?: (value: T) => void
  conflict: () => Error
  mkdir?: boolean
}): void {
  const current = options.read()
  if (options.expectedRevision !== current.revision) throw options.conflict()
  atomicWriteTextFile(options.file, options.text, {
    mkdir: options.mkdir,
    mode: current.mode,
    beforeReplace: () => {
      const again = options.read()
      if (again.revision !== current.revision) throw options.conflict()
      options.recheck?.(again)
    },
  })
}
