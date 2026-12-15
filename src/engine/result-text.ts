import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { CompiledRule, CompiledRuleAction } from './compile/rule-definition.ts'
import type { Rule } from './conditions/evaluation.ts'
import type { MountRuleSourcesOptions } from './rule-runtime.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import type { WarnOnce } from './shared.ts'
import { isDeepStrictEqual } from 'node:util'
import { actionFailure } from './actions/shared.ts'
import { record } from './registry/definitions.ts'
import { resultTextOwners } from './result-text-owners.ts'
import { executableToolDefinition, toolStepFor } from './tool-scope.ts'

type Region = 'web-notice' | 'sandbox'
type Range = [start: number, end: number]
export interface ResultTextEdit { region: Region; match: string; text: string }
export interface ResultTextEditPlan {
  edits: readonly ResultTextEdit[]
  plugin: string
  warnOnce?: WarnOnce
  take?(exec: ToolExecution): boolean
  onUnavailable?(reason: string, exec: ToolExecution): void
  onApplied?(exec: ToolExecution): void
}
export interface ResultTextPlan extends ResultTextEditPlan {
  owner: object
  entry: BoundEntry
  matches(exec: ToolExecution, result: ToolExecutionResult): boolean
}

interface ResultFields {
  sources?: unknown
  truncated?: unknown
  url?: unknown
  statusCode?: unknown
  operations?: { code?: string; status: string; message: string }[]
  sandbox?: { denied?: boolean; mode?: string }
}

const regions = new Set<unknown>(['web-notice', 'sandbox'])
const namesFor = (region: Region) => region === 'web-notice' ? ['web_search', 'web_fetch']
  : ['bash', 'pwsh', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'run_code']
const singleText = (content: ToolExecutionResult['content']) => Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
  && typeof content[0].text === 'string' ? content[0] : undefined

function verifiedOwner(definition: ToolDefinition | undefined, region: Region) {
  if (!definition) return
  const owner = resultTextOwners.renderers.get(definition.output?.render)
  if (!owner) return
  const supported = region === 'web-notice' ? owner.owner === '@deepseek-ai/dsh-tool-web'
    : region === 'sandbox' && ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-str-replace-editor'].includes(owner.owner)
  if (supported && owner.isActive() && owner.execute === definition.execute && owner.project === definition.projectContent
    && owner.finalize === definition.finalizeContent) return owner
}

export function resultTextOwnerStatus(definition: ToolDefinition | undefined, region: Region) {
  const available = verifiedOwner(definition, region) !== undefined
  return { available, reason: available ? '' : 'verified official result registration unavailable' }
}

export function bindResultTextDependencies(rule: CompiledRule & Rule, moduleId: string, onOutcome?: MountRuleSourcesOptions['onOutcome']) {
  const controls = rule.actions.filter((action): action is CompiledRuleAction & { edits: ResultTextEdit[] } =>
    action.kind === 'tool-result' && action.action === 'edit-text').map(action => ({
    action, dependent: new Set<string | undefined>(rule.actions.filter(candidate => action.branchPath.every((part, index) => candidate.branchPath[index] === part)).map(candidate => candidate.id)),
  }))
  if (controls.length === 0) return
  rule.resultTextAvailable = (entry, frame) => {
    if (frame.channel !== 'system-prompt/assemble') return true
    const related = controls.filter(control => control.dependent.has(entry.ruleActionId ?? entry.id))
    if (related.length === 0) return true
    const context = frame.args[1] as AssembleContext | undefined
    const tools = context?.agent?.ctx?.get?.('tools')
    let ready = true
    for (const { action } of related) for (const region of new Set(action.edits.map(edit => edit.region))) {
      const targets = context?.toolStep === undefined ? [] : namesFor(region).map(name => [
        name, executableToolDefinition(tools, name, context.agent, context.toolStep),
      ] as const).filter(([, definition]) => definition !== undefined)
      const failures = targets.map(([name, definition]) => ({ name, ...resultTextOwnerStatus(definition, region) })).filter(status => !status.available)
      if (targets.length > 0 && failures.length === 0) continue
      ready = false
      const reason = targets.length === 0 ? `${region}: verified official result owner or resolved tool step unavailable`
        : failures.map(status => `${status.name}: ${status.reason}`).join('; ')
      const reported = frame.resultTextDependencies ??= new Set<string>()
      const key = JSON.stringify([moduleId, rule.id, action.id, region])
      if (!reported.has(key)) {
        reported.add(key)
        try { onOutcome?.({ moduleId, ruleId: rule.id, actionId: action.id, channel: 'tool:results',
          definitionRevision: rule.definitionRevision, agentId: frame.subject?.agent?.id,
          outcome: 'unavailable', identityOutcome: 'condition-unavailable', reason }) } catch {}
      }
    }
    return ready
  }
}

export function validateResultTextEdits(edits: unknown, plugin: string): asserts edits is ResultTextEdit[] {
  if (!Array.isArray(edits) || edits.length === 0) throw new TypeError(`${plugin}: tool-result.edits must be a non-empty array`)
  for (const entry of edits) {
    if (!record(entry) || Object.keys(entry).some(key => !['region', 'match', 'text'].includes(key))
      || !regions.has(entry.region) || typeof entry.match !== 'string' || entry.match.length === 0 || typeof entry.text !== 'string') {
      throw new TypeError(`${plugin}: tool-result.edits entries must be { region: web-notice|sandbox, match: non-empty string, text: string }`)
    }
  }
}

function resultRegion(region: Region, exec: ToolExecution, result: ToolExecutionResult, definition: ToolDefinition | undefined, original: string): Range | undefined {
  const value = result.value as ResultFields
  const evidence = result.isError ? undefined : resultTextOwners.results.get(value)
  const owner = verifiedOwner(definition, region)
  if (owner === undefined) return undefined
  if (region === 'sandbox' && result.isError === true) {
    return ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-str-replace-editor'].includes(owner.owner)
      && result.error?.info?.code === 'FS_SANDBOX_DENIED' && owner.failures.get(exec) === result.error.message
      && original === `Error: ${result.error.message}`
      ? [7, original.length] : undefined
  }
  if (result.isError) return undefined
  if (evidence?.render !== definition!.output.render || evidence.execute !== definition!.execute
    || evidence.args !== exec.arguments || evidence.text !== original) return undefined
  if (region === 'web-notice') {
    if (owner.owner !== '@deepseek-ai/dsh-tool-web') return undefined
    let start
    if (exec.name === 'web_search' && Array.isArray(value?.sources) && typeof value.truncated === 'boolean') start = 0
    if (exec.name === 'web_fetch' && typeof value?.url === 'string' && Number.isInteger(value.statusCode)) {
      const header = `Fetched ${value.url} (HTTP ${value.statusCode})\n\n`
      if (original.startsWith(header)) start = header.length
    }
    if (start === undefined) return undefined
    const end = original.indexOf('\n\n', start)
    return end < 0 ? undefined : [start, end]
  }
  if (owner.owner === '@deepseek-ai/dsh-tool-fs' && exec.name === 'apply_patch' && Array.isArray(value?.operations)) {
    const failures = value.operations.filter(operation => operation?.code === 'FS_SANDBOX_DENIED'
      && ['failed', 'unknown'].includes(operation.status) && typeof operation.message === 'string' && operation.message.length > 0)
    if (failures.length !== 1) return undefined
    const message = failures[0]!.message
    const start = original.indexOf(message)
    return start >= 0 && original.indexOf(message, start + 1) < 0 ? [start, start + message.length] : undefined
  }
  if (value?.sandbox?.denied !== true) return undefined
  if (!['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh'].includes(owner.owner)) return undefined
  const marker = `[sandbox: file access denied under ${value.sandbox.mode} mode]`
  const start = original.lastIndexOf(marker)
  return start >= 0 && (start === 0 || original[start - 1] === '\n') ? [start, original.length] : undefined
}

export function editResultText<D extends PostToolDecision>(exec: ToolExecution, result: ToolExecutionResult, decision: D,
  plans: readonly ResultTextEditPlan[], originalDefinition?: ToolDefinition) {
  if (decision?.kind !== 'accept' || Object.hasOwn(decision, 'value') || decision.content !== undefined
    && !isDeepStrictEqual(decision.content, result.content)) return decision
  const block = singleText(result.content)
  const original = block?.text
  const definition = originalDefinition ?? exec.definition
  let content = result.content
  let selected = new Map<Region, { range: Range; text: string }>(), applied = new Set<string>()
  for (const plan of plans) {
    const previous = selected, previousApplied = applied
    selected = new Map([...selected].map(([key, value]) => [key, { ...value }]))
    applied = new Set(applied)
    const reasons: string[] = []
    let changed = false, matched = false
    for (const entry of plan.edits) {
      if (!namesFor(entry.region).includes(exec.name)) continue
      if (resultTextOwnerStatus(definition, entry.region).available) {
        if (entry.region === 'web-notice' && result.isError) continue
        if (entry.region === 'sandbox') {
          const value = result.value as ResultFields
          if (result.isError ? result.error?.info?.code !== 'FS_SANDBOX_DENIED'
            : value?.sandbox?.denied !== true && !(exec.name === 'apply_patch'
              && value?.operations?.some(operation => operation?.code === 'FS_SANDBOX_DENIED'))) continue
        }
      }
      const key = JSON.stringify(entry)
      if (applied.has(key)) { matched = true; continue }
      let region = selected.get(entry.region)
      if (region === undefined && original !== undefined) {
        const range = resultRegion(entry.region, exec, result, definition, original)
        if (range !== undefined) { region = { range, text: original.slice(...range) }; selected.set(entry.region, region) }
      }
      const at = region?.text.indexOf(entry.match) ?? -1
      const mixed = entry.region === 'web-notice' && region?.text !== entry.match
      if (!region || at < 0 || mixed || region.text.indexOf(entry.match, at + 1) >= 0) {
        const reason = exec.name === 'run_code'
          ? `${plan.plugin}: tool-result run_code sandbox editing requires the retired early transport owner`
          : `${plan.plugin}: tool-result ${JSON.stringify(exec.name)} ${entry.region} owner or match missing or ambiguous; skipped`
        reasons.push(reason)
        plan.warnOnce?.(reason)
        continue
      }
      matched = true
      applied.add(key)
      const text = region.text.slice(0, at) + entry.text + region.text.slice(at + entry.match.length)
      changed ||= text !== region.text
      region.text = text
    }
    if (changed && plan.take?.(exec) === false) { selected = previous; applied = previousApplied; continue }
    try {
      if (reasons.length > 0) plan.onUnavailable?.(reasons.join('; '), exec)
      else if (matched) plan.onApplied?.(exec)
    } catch {}
  }
  if (selected.size > 0) {
    let text = original!
    for (const { range: [start, end], text: replacement } of [...selected.values()].sort((a, b) => b.range[0] - a.range[0])) {
      text = text.slice(0, start) + replacement + text.slice(end)
    }
    if (text !== original) content = [{ ...block!, text }]
  }
  return content === result.content ? decision : { ...decision, content }
}

resultTextOwners.project = (exec, result, definition) => {
  const plans = toolStepFor(exec)?.resultTextPlans
  if (plans === undefined) return undefined
  resultTextOwners.handled.add(exec)
  resultTextOwners.prepared.set(exec, { plans, definition, result })
  return undefined
}

resultTextOwners.finalize = (exec, result) => {
  const prepared = resultTextOwners.prepared.get(exec)
  resultTextOwners.prepared.delete(exec)
  if (prepared === undefined || exec.signal.aborted || result.isError !== prepared.result.isError || result.value !== prepared.result.value
    || !isDeepStrictEqual(result.error, prepared.result.error) || !isDeepStrictEqual(result.meta, prepared.result.meta)
    || !isDeepStrictEqual(result.content, prepared.result.content)) return undefined
  try {
    const active = prepared.plans.filter(plan => plan.matches(exec, result))
    const decision: PostToolDecision = { kind: 'accept' }
    return editResultText(exec, result, decision, active, prepared.definition).content
  }
  catch (error) {
    for (const plan of prepared.plans) try { plan.warnOnce?.(`${plan.plugin}: result text finalization failed; keeping original content: ${actionFailure(error)}`) } catch {}
    return undefined
  }
}
