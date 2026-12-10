export interface TargetQueue {
  run<T>(key: string, task: () => T | Promise<T>): Promise<T>
}

export function createTargetQueue(): TargetQueue {
  const tails = new Map<string, Promise<void>>()
  return {
    run<T>(key: string, task: () => T | Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve()
      const run = previous.then(() => task())
      const entry = run.then(() => undefined, () => undefined)
      tails.set(key, entry)
      void entry.then(() => {
        if (tails.get(key) === entry) tails.delete(key)
      })
      return run
    },
  }
}
