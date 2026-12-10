import type { UserMessage } from '@deepseek-ai/dsh-llm'

export function pluginMessage(prefix: string, text: string, summary: string): UserMessage
