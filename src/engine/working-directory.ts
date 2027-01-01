import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-working-directory'
import { getService } from './shared.ts'

export function workingDirectory(ctx: Context | undefined, session: Agent['session'] | undefined) {
  if (!session) return { cwd: undefined }
  const service = ctx?.get('workingDirectory')
  const remote = service?.host(session)
  if (remote) return { cwd: remote.cwd, host: remote.id }
  // DSH's sandbox policy also uses the header when the directory service isn't installed.
  return { cwd: service ? service.get(session) : session.header?.cwd || undefined }
}

export function skillLocation(ctx: Context, session: Agent['session'] | undefined) {
  const target = workingDirectory(ctx, session)
  if (!session || target.host === undefined) return target
  const policy = getService<{ canSwitchHosts(session: Agent['session']): boolean }>(ctx, 'execHostPolicy')
  return { ...target, hostIsOnlyMachine: policy?.canSwitchHosts(session) === false }
}

export function localWorkingDirectory(ctx: Context | undefined, session: Agent['session'] | undefined) {
  const target = workingDirectory(ctx, session)
  return target.host === undefined ? target.cwd : undefined
}
