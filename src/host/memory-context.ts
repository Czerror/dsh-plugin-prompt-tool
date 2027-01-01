import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { ensureDataDirectory, resolveModuleFilePath } from './module-file-path.ts'
import { readModuleFile } from './module-files.ts'
import { redactCredentials as seal } from './redact-credentials.ts'
import { memoryOverview } from './memory-view.ts'
import { DEFAULT_SELF_BUDGET_BYTES } from '../engine/capabilities/options.ts'
import { revisionOf, withModuleLock } from './module-write.ts'

const MEMORY_CONTEXT_SNAPSHOT = 'data/.memory/overview.md'
export const memoryContributionTag = revisionOf
export interface MemoryIndexStatus { state: string; files?: number; sessions?: number; events?: number; observedAt?: string; error?: string }
interface MemoryContextAgent { session: { id: string; header?: { delegationDepth?: number } } }

export interface MemoryContextParts {
  heading: string
  baseline: string
  learning: Array<{ id: string; text: string }>
  facts: Array<{ id: string; text: string }>
}

export function deriveMemoryContextParts(moduleDir: string, agent: MemoryContextAgent, budgetBytes: number, learning: MemoryContextParts['learning'], facts: MemoryContextParts['facts'], body = ''): MemoryContextParts {
  if (!agent?.session?.id) throw new Error('记忆上下文缺少实际 Agent 身份')
  const audience = (agent.session.header?.delegationDepth ?? 0) > 0 ? '子代理' : '主会话'
  const scope = seal(`- 来源模块 moduleId：${basename(moduleDir)}\n- 受众：${audience}`)
  const content = body.trim() ? seal(body) : ''
  const header = (name: string) => [content, `## ${name}`, scope].filter(Boolean).join('\n')
  const ids = new Set(['context', 'omission:budget'])
  for (const row of [...learning, ...facts]) {
    if (ids.has(row.id)) throw new Error('记忆上下文贡献 ID 重复')
    ids.add(row.id)
  }
  const contribution = (row: { id: string; text: string }) => `[贡献 ${memoryContributionTag(row.id)}] ${seal(row.text)}`
  const parts: MemoryContextParts = { heading: header('模块上下文'), baseline: header('模块全量快照'), learning: [], facts: [] }
  const budget = validateSelfBudget(budgetBytes)
  let text = parts.baseline
  for (const row of learning) {
    const sealed = contribution(row)
    parts.learning.push({ id: row.id, text: sealed })
    text += '\n' + sealed
  }
  if (Buffer.byteLength(text) > budget) throw new Error('记忆上下文超预算')
  const omitted = '- 未注入其余状态。'
  for (const [index, row] of facts.entries()) {
    const sealed = contribution(row)
    const reserve = index + 1 < facts.length ? '\n' + omitted : ''
    if (Buffer.byteLength(text + '\n' + sealed + reserve) > budget) {
      if (Buffer.byteLength(text + '\n' + omitted) > budget) throw new Error('记忆上下文省略说明超预算')
      parts.facts.push({ id: 'omission:budget', text: omitted })
      break
    }
    parts.facts.push({ id: row.id, text: sealed })
    text += '\n' + sealed
  }
  return parts
}

export function validateSelfBudget(value: unknown = DEFAULT_SELF_BUDGET_BYTES): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1024 || value > 65536) throw new Error('记忆上下文预算必须为 1024–65536 字节')
  return value
}

export function readMemoryContextSnapshot(moduleDir: string): { content: string; revision: string | null } {
  const file = join(moduleDir, MEMORY_CONTEXT_SNAPSHOT)
  assertNoModuleLinks(file)
  if (!modulePathExists(file)) return { content: '', revision: null }
  const content = readModuleFile(moduleDir, MEMORY_CONTEXT_SNAPSHOT).content
  return { content, revision: revisionOf(content) }
}

function selfInputs(moduleDir: string, overview = memoryOverview) {
  const ledger = overview(moduleDir)
  return { ledger, version: ledger.revision + ':' + ledger.pendingVersion + ':' + ledger.initialized }
}

function deriveMemoryContext(moduleDir: string, index: MemoryIndexStatus, budgetBytes = DEFAULT_SELF_BUDGET_BYTES, overview = memoryOverview) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const input = selfInputs(moduleDir, overview)
    const candidate = renderSelfFacts(input, index, budgetBytes)
    if (selfInputs(moduleDir, overview).version === input.version) return candidate
  }
  throw new Error('记忆上下文来源持续变化，无法形成一致候选')
}

function renderSelfFacts({ ledger, version }: ReturnType<typeof selfInputs>, index: MemoryIndexStatus, budgetBytes: number) {
  const budget = validateSelfBudget(budgetBytes)
  const count = (key: 'files' | 'sessions' | 'events'): number => {
    const value = index[key] ?? 0
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('记忆上下文索引状态无效')
    return value
  }
  const now = new Date().toISOString()
  const lines = ['## 诊断快照（非实时）', `- 快照时刻：${now}`,
    `- 账本：共 ${ledger.total} 条；未结 ${ledger.open} 条；历史待核对 ${ledger.pendingReview} 条${ledger.initialized ? '' : '；历史分界待初始化'}`,
    `- 索引：${index.state}${index.files === undefined ? '' : `；文件 ${count('files')}；会话 ${count('sessions')}；事件 ${count('events')}`}`,
    `- 索引最近成功观测：${index.observedAt ?? '尚未观测'}；未扫描外部变化时不保证当前一致。`]
  const remaining = (shown: number) => `- 未展示事项：${ledger.items.length - shown}`
  if (Buffer.byteLength([...lines, remaining(0)].join('\n')) + 1 > budget) throw new Error('记忆上下文超预算，已保留原快照')
  let shown = 0
  for (const item of ledger.items.slice(0, 3)) {
    const summary = seal(item.summary)
    const line = `- [${item.status}] ${item.id}：${summary.slice(0, 240)}${summary.length > 240 ? '…（摘要）' : ''}`
    if (Buffer.byteLength([...lines, line, remaining(shown + 1)].join('\n')) + 1 > budget) break
    lines.push(line); shown += 1
  }
  lines.push(remaining(shown))
  return { content: lines.join('\n') + '\n', version }
}

export function refreshMemoryContext(moduleDir: string, index: MemoryIndexStatus, options: { expectedRevision: string | null; signal?: AbortSignal; budgetBytes?: number; overview?: typeof memoryOverview }) {
  options.signal?.throwIfAborted()
  const candidate = deriveMemoryContext(moduleDir, index, options.budgetBytes, options.overview)
  const content = candidate.content
  return withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    options.signal?.throwIfAborted()
    if (readMemoryContextSnapshot(moduleDir).revision !== options.expectedRevision) throw new Error('记忆上下文快照版本冲突')
    const assertCurrent = () => {
      const current = selfInputs(moduleDir, options.overview)
      if (current.version !== candidate.version) throw new Error('记忆上下文来源版本冲突')
    }
    assertCurrent()
    const data = ensureDataDirectory(moduleDir), stateDir = join(data, '.memory')
    assertNoModuleLinks(stateDir)
    mkdirSync(stateDir, { recursive: true })
    const target = resolveModuleFilePath(moduleDir, MEMORY_CONTEXT_SNAPSHOT, ['data'])
    const temp = join(stateDir, '.overview-' + randomUUID() + '.tmp')
    try {
      writeFileSync(temp, content, { flag: 'wx', encoding: 'utf8' })
      options.signal?.throwIfAborted()
      if (readMemoryContextSnapshot(moduleDir).revision !== options.expectedRevision) throw new Error('记忆上下文快照版本冲突')
      assertCurrent()
      renameSync(temp, target)
    } finally { rmSync(temp, { force: true }) }
    return { state: 'ready' as const, revision: revisionOf(content), bytes: Buffer.byteLength(content) }
  })
}

export function renderMemoryContext(parts: MemoryContextParts): string {
  return [parts.baseline, ...parts.learning.map(row => row.text), ...parts.facts.map(row => row.text)].join('\n')
}
