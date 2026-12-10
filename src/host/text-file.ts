import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const DEFAULT_MODE = 0o644

export function atomicWriteTextFile(file: string, content: string, options: {
  mode?: number
  mkdir?: boolean
  beforeReplace?: () => void
} = {}): void {
  if (options.mkdir === true) mkdirSync(dirname(file), { recursive: true })
  const mode = options.mode ?? targetMode(file)
  const uuid = randomUUID()
  const namedTemporary = `.${basename(file)}.tmp-${uuid}`
  const temporary = join(dirname(file), Buffer.byteLength(namedTemporary) <= 255 ? namedTemporary : `.tmp-${uuid}`)
  try {
    // 暂存先限属主访问，设置目标权限后再替换。
    writeFileSync(temporary, content, mode === undefined
      ? { encoding: 'utf8', flag: 'wx', mode: DEFAULT_MODE }
      : { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (mode !== undefined) chmodSync(temporary, mode & 0o7777)
    options.beforeReplace?.()
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch {}
    throw error
  }
}

function targetMode(file: string): number | undefined {
  try {
    return statSync(file).mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
