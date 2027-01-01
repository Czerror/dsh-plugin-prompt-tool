import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-working-directory'

export function currentWorkingDirectory(ctx: Context | undefined, session: Agent['session'] | undefined): string | undefined {
  if (session === undefined) return undefined
  // Match the host's sandbox policy when workingDirectory is not installed.
  const cwd = ctx?.get('workingDirectory')?.get(session) ?? session.header?.cwd
  return cwd || undefined
}
