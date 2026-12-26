import { createTargetQueue } from '../../shared/target-queue.ts'
import type { PublicationFailure } from '../../shared/publication.ts'
import { failureReason, ModuleWriteError } from '../../host/module-write.ts'

export interface PublicationIssue {
  moduleId?: string
  error: Error
}

export class PartialPublicationError extends AggregateError {
  readonly byModule: Map<string | undefined, PublicationIssue[]>
  readonly checkedAllAgents: boolean

  constructor(issues: PublicationIssue[], checkedAllAgents: boolean) {
    const errors = issues.map(issue => issue.error)
    super(errors, errors.map(failureReason).join('；'))
    this.byModule = Map.groupBy(issues, issue => issue.moduleId)
    this.checkedAllAgents = checkedAllAgents
  }
}

interface PublicationQueueOptions {
  publish(moduleIds: readonly string[] | undefined, retry: readonly string[] | true, expected?: { id: string; generation: string }): Promise<boolean | void>
  warn(message: string): void
}

export function createPublicationQueue(options: PublicationQueueOptions) {
  const serial = createTargetQueue()
  const ids = new Set<string>()
  const retries = new Set<string>()
  const errors = new Map<string | undefined, PublicationFailure>()
  let summary: PublicationFailure | undefined
  let all = false, retryAll = false, active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerDone: Promise<void> | undefined
  let resolveTimer: (() => void) | undefined
  let running: Promise<void> | undefined
  let waiting: Promise<void> | undefined

  const cancelTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    resolveTimer?.()
    resolveTimer = undefined
    timerDone = undefined
  }
  const assertActive = (): void => {
    if (!active) throw new Error('publication queue released')
  }
  const include = (id?: string): void => {
    if (id === undefined) { all = true; ids.clear() }
    else if (!all) ids.add(id)
  }
  const clearChecked = (modules?: readonly string[]): void => {
    if (modules === undefined) {
      errors.clear()
      summary = undefined
    } else for (const id of modules) errors.delete(id)
  }
  const recordFailure = (error: unknown, modules?: readonly string[]): PublicationFailure => {
    const message = failureReason(error)
    const at = Date.now()
    if (error instanceof PartialPublicationError) {
      for (const [moduleId, issues] of error.byModule) {
        errors.set(moduleId, { moduleId, message: issues.map(issue => issue.error.message).join('；'), at })
      }
    } else if (modules) {
      for (const moduleId of modules) errors.set(moduleId, { moduleId, message, at })
    } else errors.set(undefined, { message, at })
    try { options.warn(message) } catch {}
    return { message, at }
  }
  const publish = async (modules: readonly string[] | undefined, retry: readonly string[] | true, expected?: { id: string; generation: string }): Promise<void> => {
    try {
      const complete = await options.publish(modules, retry, expected)
      clearChecked(complete ? undefined : modules)
    } catch (error) {
      if (error instanceof ModuleWriteError && error.code === 'rules-conflict') throw error
      const partial = error instanceof PartialPublicationError
      if (partial) clearChecked(error.checkedAllAgents ? undefined : modules)
      else if (modules === undefined) clearChecked()
      const failure = recordFailure(error, modules)
      if (partial && modules === undefined && !error.byModule.has(undefined)) summary = failure
      throw error
    }
  }
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = serial.run('publication', task)
    running = next
    const finished = (): void => { if (running === next) running = undefined }
    void next.then(finished, finished)
    return next
  }
  const start = (): Promise<void> => {
    cancelTimer()
    if (waiting) return waiting
    if (running) {
      const resume = () => {
        waiting = undefined
        return start()
      }
      waiting = running.then(resume, resume)
      return waiting
    }
    if (!active || (!all && ids.size === 0)) return Promise.resolve()
    const modules = all ? undefined : [...ids]
    const retry = retryAll ? true : [...retries]
    all = false; retryAll = false; ids.clear(); retries.clear()
    return enqueue(() => publish(modules, retry))
  }

  return {
    recordFailure,
    schedule(moduleId?: string): void {
      assertActive()
      include(moduleId)
      cancelTimer()
      timerDone = new Promise(resolve => { resolveTimer = resolve })
      timer = setTimeout(() => { void start().catch(() => {}) }, 300)
    },
    flush(moduleId?: string, retry = true): Promise<void> {
      assertActive()
      if (retry) {
        include(moduleId)
        if (moduleId === undefined) retryAll = true
        else retries.add(moduleId)
      } else if (moduleId !== undefined) include(moduleId)
      return start()
    },
    flushVersion(id: string, generation: string): Promise<void> {
      assertActive()
      return enqueue(() => publish([id], [id], { id, generation }))
    },
    async settled(): Promise<void> {
      while (timerDone || running || waiting) {
        await Promise.allSettled([timerDone, running, waiting])
      }
    },
    failures(moduleId?: string): PublicationFailure[] {
      if (!active) return []
      if (moduleId !== undefined) {
        const failure = errors.get(moduleId) ?? errors.get(undefined)
        return failure ? [{ ...failure }] : []
      }
      const all = [...errors.values()].map(error => ({ ...error }))
      if (summary) all.push({ ...summary })
      return all
    },
    async dispose(): Promise<void> {
      active = false
      cancelTimer()
      all = false; retryAll = false; ids.clear(); retries.clear(); clearChecked()
      await running?.catch(() => {})
    },
  }
}
