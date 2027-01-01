import type { Fiber } from '@deepseek-ai/cordis'

export async function settleOptionalFiber(fiber: Fiber): Promise<void> {
  const settled = await fiber.settle()
  if ('reason' in settled) throw settled.reason
}
