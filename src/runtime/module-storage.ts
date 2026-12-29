import type { Context } from '@deepseek-ai/cordis'
import { openSessionVariables } from '../host/session-variables.ts'
import { openSoulKnowledge } from '../host/soul-knowledge.ts'
import { loadKnowledgeSession } from './soul-knowledge.ts'

function installOwner<T extends { dispose(): Promise<void> }>(ctx: Context, label: string, open: (scope: Context) => Promise<T>) {
  let owner: T | undefined
  ctx.inject(['storageDomain'], scope => {
    let active = true
    let mounted: T | undefined
    const opening = open(scope).then(async value => {
      if (!active) return value.dispose()
      mounted = value
      owner = value
    }).catch(error => { scope.logger?.warn?.(`${label}不可用：${String(error)}`) })
    scope.effect(() => async () => {
      if (!active) return
      active = false
      if (owner === mounted) owner = undefined
      await opening
      await mounted?.dispose()
    })
  })
  return () => owner
}

export function installModuleStorage(ctx: Context) {
  const knowledge = installOwner(ctx, '共享记忆持久状态', scope => openSoulKnowledge(scope.storageDomain,
    (id, signal, userSeqs) => loadKnowledgeSession(scope, id, signal, userSeqs), message => scope.logger?.warn?.(message)))
  const sessions = installOwner(ctx, '会话变量持久化', scope => openSessionVariables(scope.storageDomain))
  return { knowledge, sessions }
}
