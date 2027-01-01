import type { Agent } from '@deepseek-ai/dsh-agent'

// whenIdle 唤醒多个等待者时，只有第一个能占用 Agent。任务启动后的异常照常传给调用方。
export function tryRunMaintenance<T>(agent: Agent, task: (signal: AbortSignal) => Promise<T>): Promise<T> | undefined {
  try { return agent.runMaintenance(task) }
  catch (error) {
    if (!(error instanceof Error) || error.message !== 'agent "' + agent.id + '" already has active work') throw error
  }
}

export async function waitForAgentIdle(agent: Agent, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  let abort!: () => void
  try {
    await Promise.race([agent.whenIdle(), new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
