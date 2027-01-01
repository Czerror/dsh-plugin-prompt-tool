import { modulePathExists } from './module-install.ts'
import { resolveModuleReadPath } from './module-file-path.ts'
import { runModuleManifest } from './module-manifest.ts'
import { readMemoryLedgerProjection } from './memory-ledger.ts'

interface MemoryObservation { state: string; observedAt?: string; last?: unknown }
interface MemoryDiagnosticObservations {
  index?: MemoryObservation
  contextRenderedAt?: string
  contextDeliveredAt?: string
  maintenance?: MemoryObservation
  recovery?: MemoryObservation
}
interface MemoryDiagnosticCheck { name: string; state: string; observedAt?: string; reason?: string; nextAction?: string }

const indexActions: Record<string, string> = {
  unbuilt: '当前会话尚未刷新索引，可先用 search_sources 按需检索，再用 open_reference 核对原文',
  stale: '索引已过期，请核对维护状态，在会话空闲后用 check 复查',
  refreshing: '等待索引刷新完成后用 check 复查',
  failed: '查看会话面板中的维护失败原因，核对检索来源及读取权限',
}

export function readMemoryDiagnostics(moduleDir: string, observations: MemoryDiagnosticObservations = {}) {
  const observedAt = new Date().toISOString(), checks: MemoryDiagnosticCheck[] = []
  const read = (name: string, action: () => Omit<MemoryDiagnosticCheck, 'name' | 'observedAt'>): void => {
    try { checks.push({ name, observedAt, ...action() }) }
    catch (error) {
      const message = error instanceof Error ? error.message : ''
      const reason = /链接|越界|非法资源路径/.test(message) ? '来源路径不安全' : /JSON|UTF-8|格式|无效/.test(message) ? '来源格式无效' : /超过|超限/.test(message) ? '来源超过预算' : '来源不可读取'
      checks.push({ name, state: 'failed', observedAt, reason, nextAction: '核对模块声明与来源文件后重新检查' })
    }
  }
  read('manifest', () => {
    if (!modulePathExists(resolveModuleReadPath(moduleDir, 'assets/manifest.yml', ['assets']))) return { state: 'optional' }
    const checked = runModuleManifest(moduleDir, 'check'), next = runModuleManifest(moduleDir, 'next')
    if (checked.ok && next.ok) return { state: 'ready' }
    const failed = checked.entries.find(entry => !entry.ok)
    return { state: 'incomplete', reason: failed?.error ? `文件检查：${failed.error}` : '装配文件尚未齐备', nextAction: '通过正式初始化入口预览缺失项' }
  })
  read('ledger', () => {
    const ledger = readMemoryLedgerProjection(moduleDir)
    if (!ledger.initialized) return { state: 'pending-initialization', reason: '历史分界尚未初始化', nextAction: '显式初始化或通过正式账本写入口建立历史分界' }
    return ledger.pendingReview ? { state: 'pending-review', reason: `有${ledger.pendingReview}项历史记录待核对`, nextAction: '逐项核对历史条目并关闭已处理的事项' } : { state: 'ready' }
  })
  for (const [name, time] of [['context-rendered', observations.contextRenderedAt], ['context-delivered', observations.contextDeliveredAt]] as const) {
    checks.push(time ? { name, state: 'observed', observedAt: time } : { name, state: 'not-observed', nextAction: name === 'context-delivered' ? '等待实际模型投递确认' : '等待下一次真实装配' })
  }
  for (const name of ['index', 'maintenance', 'recovery'] as const) {
    const observation = observations[name]
    if (!observation) checks.push({ name, state: 'not-observed', nextAction: '核对能力启用并等待运行观测' })
    else if (name !== 'index' && observation.state === 'ready' && observation.last == null && !observation.observedAt) checks.push({ name, state: 'not-observed', reason: '仅已装配，尚无执行证据' })
    else {
      const check: MemoryDiagnosticCheck = { name, state: observation.state }
      if (observation.observedAt) check.observedAt = observation.observedAt
      if (name === 'index' && indexActions[observation.state]) check.nextAction = indexActions[observation.state]
      else if (name === 'maintenance' && observation.state === 'idle') check.nextAction = '按需维护，当前没有刷新任务'
      else if (!['ready', 'success'].includes(observation.state)) check.nextAction = '核对能力状态与最近执行证据'
      checks.push(check)
    }
  }
  return { state: checks.every(check => ['ready', 'observed', 'success', 'optional'].includes(check.state)) ? 'ready' as const : 'attention' as const, observedAt, checks }
}
