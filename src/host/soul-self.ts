import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { ensureDataDirectory, resolveModuleFilePath } from './module-file-path.ts'
import { readModuleFile } from './module-files.ts'
import { readSoulLedgerProjection } from './soul-ledger.ts'
import { DEFAULT_SELF_BUDGET_BYTES } from '../engine/capabilities/options.ts'
import { revisionOf, withModuleLock } from './module-write.ts'

const SOUL_SELF_SOURCE = 'data/SELF.src.md'
const SOUL_SELF_SNAPSHOT = 'data/.soul/SELF.md'
export const SOUL_CONTEXT_RESET = '以下为当前有效上下文；未列出的贡献不再作为当前依据。'
export const soulContributionTag = revisionOf
export interface SoulIndexStatus { state: string; files?: number; sessions?: number; events?: number; observedAt?: string; error?: string }
interface SoulSelfAgent { session: { id: string; header?: { delegationDepth?: number } } }
type SoulSelfTemplate = (source: string) => string

export interface SoulSelfParts {
  identity: string
  learning: Array<{ id: string; text: string }>
  facts: Array<{ id: string; text: string }>
}

function selfIdentity(moduleDir: string, agent: SoulSelfAgent, template?: SoulSelfTemplate) {
  if (!agent?.session?.id) throw new Error('SELF 缺少实际 Agent 身份')
  const source = readModuleFile(moduleDir, SOUL_SELF_SOURCE).content
  const identity = template?.(source) ?? source
  if (!identity.trim()) throw new Error('SELF 缺少固定人设：请填写规则的注入内容或补全 data/SELF.src.md')
  const audience = (agent.session.header?.delegationDepth ?? 0) > 0 ? '子代理' : '主会话'
  return seal(identity) + seal(`\n## 当前运行身份\n- 来源模块 moduleId：${basename(moduleDir)}\n- 本会话：${agent.session.id}\n- 受众：${audience}\n- 绑定后按需用 soul_ledger。查主题用 recall，明确续做用 resume，查详情用 detail。\n`)
}

export function deriveSoulSelfParts(moduleDir: string, agent: SoulSelfAgent, budgetBytes: number, learning: SoulSelfParts['learning'], facts: SoulSelfParts['facts'], template?: SoulSelfTemplate): SoulSelfParts {
  const ids = new Set<string>()
  for (const row of [...learning, ...facts]) {
    if (ids.has(row.id)) throw new Error('SELF 贡献 ID 重复')
    ids.add(row.id)
  }
  const contribution = (row: { id: string; text: string }) => `[贡献 ${soulContributionTag(row.id)}] ${seal(row.text)}`
  const identity = selfIdentity(moduleDir, agent, template)
  const parts: SoulSelfParts = { identity, learning: [], facts: [] }
  const budget = validateSelfBudget(budgetBytes) - Buffer.byteLength(SOUL_CONTEXT_RESET + '\n')
  let text = identity
  for (const row of learning) {
    const sealed = contribution(row)
    parts.learning.push({ id: row.id, text: sealed })
    text += '\n' + sealed
  }
  if (Buffer.byteLength(text) > budget) throw new Error('SELF 动态上下文超预算')
  const omitted = '- 未注入其余状态。'
  for (const row of facts) {
    const sealed = contribution(row)
    if (Buffer.byteLength(text + '\n' + sealed + '\n' + omitted) > budget) {
      if (Buffer.byteLength(text + '\n' + omitted) > budget) throw new Error('SELF 省略说明超预算')
      parts.facts.push({ id: 'omission:budget', text: omitted })
      break
    }
    parts.facts.push({ id: row.id, text: sealed })
    text += '\n' + sealed
  }
  return parts
}

function seal(text: string): string {
  return text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[凭据已屏蔽]')
    .split('\n').map(line => /sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+|(?:api[_-]?key|token|secret|password|passwd|pwd|cookie)["']?\s*[:=]/i.test(line) ? '[凭据已屏蔽]' : line).join('\n')
}

export function validateSelfBudget(value: unknown = DEFAULT_SELF_BUDGET_BYTES): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1024 || value > 65536) throw new Error('SELF 预算必须为 1024–65536 字节')
  return value
}

export function readSoulSelfSnapshot(moduleDir: string): { content: string; revision: string | null } {
  const file = join(moduleDir, SOUL_SELF_SNAPSHOT)
  assertNoModuleLinks(file)
  if (!modulePathExists(file)) return { content: '', revision: null }
  const content = readModuleFile(moduleDir, SOUL_SELF_SNAPSHOT).content
  return { content, revision: revisionOf(content) }
}

function selfInputs(moduleDir: string) {
  const source = readModuleFile(moduleDir, SOUL_SELF_SOURCE).content
  const ledger = readSoulLedgerProjection(moduleDir)
  return { source, ledger, version: revisionOf(source) + ':' + ledger.revision + ':' + ledger.pendingVersion + ':' + ledger.initialized }
}

function deriveSoulSelf(moduleDir: string, index: SoulIndexStatus, budgetBytes = DEFAULT_SELF_BUDGET_BYTES) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const input = selfInputs(moduleDir)
    const candidate = renderSelfFacts(input, index, budgetBytes)
    if (selfInputs(moduleDir).version === input.version) return candidate
  }
  throw new Error('SELF 来源持续变化，无法形成一致候选')
}

function renderSelfFacts({ source, ledger }: ReturnType<typeof selfInputs>, index: SoulIndexStatus, budgetBytes: number) {
  const budget = validateSelfBudget(budgetBytes)
  const count = (key: 'files' | 'sessions' | 'events'): number => {
    const value = index[key] ?? 0
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('SELF 索引状态无效')
    return value
  }
  const now = new Date().toISOString()
  const lines = [...(source.trim() ? [seal(source), ''] : []), '## 活体（当前权威事实）',
    `- 账本：共 ${ledger.total} 条；未结 ${ledger.open} 条；历史待核对 ${ledger.pendingReview} 条${ledger.initialized ? '' : '；历史分界待初始化'}`,
    `- 主导：${ledger.lead ? seal(ledger.lead['概要']).slice(0, 160) : '尚无 lead 记录'}`,
    `- 索引：${index.state}${index.files === undefined ? '' : `；文件 ${count('files')}；会话 ${count('sessions')}；事件 ${count('events')}`}`,
    `- 索引最近成功观测：${index.observedAt ?? '尚未观测'}；未扫描外部变化时不保证当前一致。`]
  const remaining = (shown: number) => `- 未展示事项：${ledger.items.length - shown}；用 soul_ledger list 的需处理视图分页读取。`
  const reserve = 224
  if (Buffer.byteLength([...lines, remaining(0)].join('\n')) > budget - reserve) throw new Error('SELF 超预算，需精简骨架；旧快照保留')
  let shown = 0
  for (const item of ledger.items.slice(0, 3)) {
    const summary = seal(item.entry['概要'])
    const line = `- [${item.status}] ${item.id}：${summary.slice(0, 240)}${summary.length > 240 ? '…（摘要）' : ''}`
    if (Buffer.byteLength([...lines, line, remaining(shown + 1)].join('\n')) > budget - reserve) break
    lines.push(line); shown += 1
  }
  lines.push(remaining(shown))
  return { content: lines.join('\n') + '\n', sourceRevision: revisionOf(source), ledgerRevision: ledger.revision, pendingVersion: ledger.pendingVersion, observedAt: now }
}

export function refreshSoulSelf(moduleDir: string, index: SoulIndexStatus, options: { expectedRevision: string | null; signal?: AbortSignal; budgetBytes?: number }) {
  options.signal?.throwIfAborted()
  const candidate = deriveSoulSelf(moduleDir, index, options.budgetBytes)
  const content = candidate.content.replace('## 活体（当前权威事实）', `## 诊断快照（非实时）\n- 快照时刻：${candidate.observedAt}`)
  return withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    options.signal?.throwIfAborted()
    if (readSoulSelfSnapshot(moduleDir).revision !== options.expectedRevision) throw new Error('SELF 快照版本冲突')
    const assertCurrent = () => {
      const current = selfInputs(moduleDir)
      if (revisionOf(current.source) !== candidate.sourceRevision || current.ledger.revision !== candidate.ledgerRevision
        || current.ledger.pendingVersion !== candidate.pendingVersion) throw new Error('SELF 来源版本冲突')
    }
    assertCurrent()
    const data = ensureDataDirectory(moduleDir), stateDir = join(data, '.soul')
    assertNoModuleLinks(stateDir)
    mkdirSync(stateDir, { recursive: true })
    const target = resolveModuleFilePath(moduleDir, SOUL_SELF_SNAPSHOT, ['data'])
    const temp = join(stateDir, '.self-' + randomUUID() + '.tmp')
    try {
      writeFileSync(temp, content, { flag: 'wx', encoding: 'utf8' })
      options.signal?.throwIfAborted()
      if (readSoulSelfSnapshot(moduleDir).revision !== options.expectedRevision) throw new Error('SELF 快照版本冲突')
      assertCurrent()
      renameSync(temp, target)
    } finally { rmSync(temp, { force: true }) }
    return { state: 'ready' as const, revision: revisionOf(content), bytes: Buffer.byteLength(content) }
  })
}

export function renderSoulSelf(moduleDir: string, agent: SoulSelfAgent, signal?: AbortSignal, budgetBytes = DEFAULT_SELF_BUDGET_BYTES, _index?: SoulIndexStatus, runtimeLines: readonly string[] = [], template?: SoulSelfTemplate, allowLegacyLedger = true, learning: readonly { text: string; protected: boolean }[] = []): string {
  signal?.throwIfAborted()
  let text = selfIdentity(moduleDir, agent, template)
  if (!allowLegacyLedger) text += '- 旧账本待归类，按授权查阅。\n'
  const core = learning.filter(row => row.protected)
  if (core.length) text += '\n## 已确认核心与锁定偏好\n' + core.map(row => seal(row.text)).join('\n') + '\n'
  if (Buffer.byteLength(text) > validateSelfBudget(budgetBytes)) throw new Error('SELF 动态上下文超预算')
  for (const line of runtimeLines) {
    const available = budgetBytes - Buffer.byteLength(text) - 1
    const sealed = seal(line)
    if (Buffer.byteLength(sealed) <= available) { text += sealed + '\n'; continue }
    const suffix = '…（未注入其余状态；可按需回取）'
    let summary = ''
    for (const char of sealed) {
      if (Buffer.byteLength(summary + char + suffix) > available) break
      summary += char
    }
    if (Buffer.byteLength(summary + suffix) > available) throw new Error('SELF 省略说明超预算，需精简骨架或学习')
    text += summary + suffix + '\n'
    break
  }
  return text
}
