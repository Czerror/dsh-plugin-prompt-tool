import { createTargetQueue } from '../../shared/target-queue.ts'
export interface SerialTaskQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>
}

export function createSerialTaskQueue(): SerialTaskQueue {
  const queue = createTargetQueue()
  return { enqueue: task => queue.run('global', task) }
}
