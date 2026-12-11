import type { Agent } from '@deepseek-ai/dsh-agent'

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
