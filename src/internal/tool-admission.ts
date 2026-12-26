import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution, ToolGuard } from '@deepseek-ai/dsh-tools'
import { currentToolExecution, hasToolStep, toolStepFor, type StepDescriptionPlan, type ToolStep } from '../engine/tool-scope.ts'
import { applyToolDescriptions } from '../engine/actions/assembly.ts'

type Blocks = (name: string) => boolean
interface Admission {
  allowed: Set<string>
  denied: Set<string>
  gates: Blocks[]
  staticGates: Blocks[]
}
const admissions = new WeakMap<ToolStep, Admission>()

function isPrivateProgramBinding(step: ToolStep, exec?: ToolExecution) {
  if (!exec?.parent || !exec.definition || exec.schema?.name !== exec.name || exec.name.startsWith('mcp__')) return false
  const parent = currentToolExecution()
  if (!parent || parent.name === 'run_code' || parent.token !== exec.parent.token) return false
  if (parent.agent !== exec.agent || parent.toolStep !== exec.toolStep || parent.rootCallId !== exec.rootCallId) return false
  return step.projected?.has(parent.name) === true
    && (step.candidates.get(parent.name) === parent.definition || step.projected.get(parent.name) === parent.definition)
}

function beginAdmission(step: ToolStep, available: ReadonlySet<string>): Admission {
  const admission: Admission = { allowed: new Set(step.allowed ?? available), denied: new Set(), gates: [], staticGates: [] }
  const { allowed, denied, gates, staticGates } = admission
  const previous = step.blocksTool
  const previousDenial = step.deniesRequest
  step.allowed = allowed
  step.blocksTool = (name, exec) => {
    if (previous?.(name, exec) || denied.has(name)) return true
    if (step.candidates.has(name)) return !allowed.has(name)
    return gates.some(blocks => blocks(name)) && !isPrivateProgramBinding(step, exec)
  }
  step.deniesRequest = name => previousDenial?.(name) === true || denied.has(name)
    || (!name.startsWith('mcp__') && staticGates.some(blocks => blocks(name)))
  admissions.set(step, admission)
  return admission
}

export function restrictTools(step: ToolStep, available: ReadonlySet<string>, blocks: Blocks, deny: ReadonlySet<string> | undefined, discoverable: boolean) {
  const admission = admissions.get(step) ?? beginAdmission(step, available)
  admission.gates.push(blocks)
  if (!discoverable) admission.staticGates.push(blocks)
  for (const name of deny ?? []) admission.denied.add(name)
  for (const name of admission.allowed) if (blocks(name)) admission.allowed.delete(name)
}

export function descriptionPlans(step: ToolStep, transport: boolean) {
  const plans = (step.toolDescriptions ?? []).map(source => ({ ...source,
    entries: source.entries.filter(entry => (entry.name === 'run_code') === transport), source,
  })).filter(plan => plan.entries.length > 0)
  const observe = ({ source }: { source: StepDescriptionPlan }, reason: string) => {
    const reasons = step.transportDescriptionReasons ??= new Map<StepDescriptionPlan, string[]>()
    const current = reasons.get(source) ?? []
    current.push(reason)
    reasons.set(source, current)
  }
  return { plans, observe }
}

export function projectDescriptions(step: ToolStep) {
  const view = step.toolSet.view(step.agent)
  if (!step.toolDescriptions?.length) return view
  const { plans, observe } = descriptionPlans(step, false)
  const source = step.toolDescriptionSource
  // 诊断以规则求值时的目录为准，声明只使用当前获准的定义。
  if (source && plans.some(plan => plan.entries.some(({ name }) => source.get(name) !== view.get(name)))) {
    applyToolDescriptions(source, plans, observe)
    return applyToolDescriptions(view, plans)
  }
  return applyToolDescriptions(view, plans, observe)
}

type Tools = Context['tools']
const serviceOf = (tools: Tools): Tools => Reflect.get(tools, symbols.original) ?? tools
const guardedRoots = new WeakSet<Context>()
const guardedServices = new WeakSet<Tools>()
const scopes = new WeakMap<Agent, { service: Tools; guards: Set<ToolGuard>; release(): void }>()

function checkStep(exec: ToolExecution) {
  const step = toolStepFor(exec)
  if (step?.status !== 'sealed') return 'prompt-tool: tool step is pending or closed'
  if (step.nativeProgram && !exec.parent && exec.definition !== step.nativeProgram) return 'prompt-tool: call tools through run_code'
  if (step.blocksTool?.(exec.name, exec) || (step.candidates.has(exec.name) && step.projected !== undefined
    && exec.name !== 'run_code' && !step.projected.has(exec.name))) return 'prompt-tool: tool is outside the sealed step'
}

// 旧步骤可经已捕获的原始服务执行，最后一个装配方撤回后仍须拒绝。
export function guardRootSteps(root: Context) {
  if (guardedRoots.has(root)) return
  guardedRoots.add(root)
  root.inject(['tools'], child => {
    const tools = child.tools
    const service = serviceOf(tools)
    tools.guard(exec => hasToolStep(exec.toolStep) ? checkStep(exec) : undefined)
    guardedServices.add(service)
    child.effect(() => () => { guardedServices.delete(service) })
  })
}

export function registerVisibilityGuard(agent: Agent, tools: Tools, guard: ToolGuard) {
  const service = serviceOf(tools)
  let scope = scopes.get(agent)
  if (scope?.service !== service) {
    const guards = new Set<ToolGuard>()
    const release = tools.guard((exec: ToolExecution & { toolSet?: unknown }) => {
      if (hasToolStep(exec.toolStep ?? exec.toolSet)) {
        return exec.toolStep && guardedServices.has(service) ? undefined : checkStep(exec)
      }
      for (const check of guards) {
        const denial = check(exec)
        if (denial !== undefined) return denial
      }
    })
    scope = { service, guards, release }
    scopes.set(agent, scope)
  }
  scope.guards.add(guard)
  return () => {
    if (!scope.guards.delete(guard) || scope.guards.size) return
    if (scopes.get(agent) === scope) scopes.delete(agent)
    scope.release()
  }
}
