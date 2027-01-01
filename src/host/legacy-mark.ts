import { basename, dirname, join } from 'node:path'
import { assertModuleSnapshotSource, assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { readModuleFile } from './module-files.ts'
import { record, revisionOf } from './module-write.ts'

interface SoulMark { text: string; recordedAt: string }
interface SoulState { mark: SoulMark | null; revision: string | null }

function statePath(moduleDir: string, sessionId: string): string {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256) throw new Error('Soul状态缺少实际会话身份')
  assertModuleSnapshotSource(dirname(moduleDir), basename(moduleDir))
  return `data/.soul/state-${revisionOf(sessionId)}.json`
}

export function readLegacySoulState(moduleDir: string, sessionId: string): SoulState {
  const path = statePath(moduleDir, sessionId)
  const target = join(moduleDir, path)
  assertNoModuleLinks(target)
  if (!modulePathExists(target)) return { mark: null, revision: null }
  const source = readModuleFile(moduleDir, path)
  if (source.bytes > 4096) throw new Error('Soul状态文件超过上限')
  let value: unknown
  try { value = JSON.parse(source.content) } catch { throw new Error('Soul状态文件损坏，不能重置') }
  if (!record(value) || value.version !== 1 || value.sessionId !== sessionId || !record(value.mark)
    || Object.keys(value).some(key => !['version', 'sessionId', 'mark'].includes(key))
    || Object.keys(value.mark).some(key => !['text', 'recordedAt'].includes(key))
    || typeof value.mark.text !== 'string' || !value.mark.text.trim() || value.mark.text.length > 512
    || Buffer.byteLength(value.mark.text) > 2048 || typeof value.mark.recordedAt !== 'string' || !Number.isFinite(Date.parse(value.mark.recordedAt))) {
    throw new Error('Soul状态文件无效或会话身份不匹配')
  }
  return { mark: { text: value.mark.text, recordedAt: value.mark.recordedAt }, revision: revisionOf(source.content) }
}
