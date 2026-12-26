import { AsyncLocalStorage } from 'node:async_hooks'
import { symbols } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext, PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import type { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import type { ToolDefinition, ToolExecution, ToolRegistry, ToolStep as HostToolStep } from '@deepseek-ai/dsh-tools'
import type { DescriptionPlan, Replacements } from './actions/assembly.ts'
import type { HostControlStep } from './host-control-agent.ts'
import type { ResultTextPlan } from './result-text.ts'
import type { RuleOutcomeReport } from './rule-runtime.ts'
import type { SubagentDepth } from './subagent-params.ts'
import { SDK_SECTION_NAME, sdkToolNames } from './sdk-strip.ts'
import { OPTIONAL_SDK_PREFIX } from './sdk-sections.ts'

type Definitions = ReadonlyMap<string, ToolDefinition>
type ToolSet = { view(scope?: object): Definitions }
export type StepDescriptionPlan = DescriptionPlan & { owner: Context; observation: RuleOutcomeReport }
export interface ToolStep extends HostControlStep, Replacements {
  status: 'pending' | 'sealed' | 'closed'
  readonly agent: Agent
  readonly modelSelection: AssembleContext['modelSelection']
  readonly toolStep: HostToolStep
  readonly nativeProgram?: ToolDefinition
  readonly candidates: Definitions
  readonly catalogComplete: boolean
  readonly originalToolSet: ToolSet
  readonly toolSet: ToolSet
  allowed?: ReadonlySet<string>
  projected?: Definitions
  blocksTool?(name: string, exec?: ToolExecution): boolean
  discoveryTool?: string
  unlockedTools?: Set<string>
  deniesRequest?(name: string): boolean
  subagentParams?: readonly SubagentDepth[]
  subagentObservations?: RuleOutcomeReport[]
  resultTextPlans?: readonly ResultTextPlan[]
  toolDescriptionSource?: Definitions
  toolDescriptions?: StepDescriptionPlan[]
  skillDescriptions?: StepDescriptionPlan[]
  transportDescriptionsApplied?: boolean
  skillDescriptionsSettled?: boolean
  transportDescriptionReasons?: Map<StepDescriptionPlan, string[]>
  skillDescriptionReasons?: Map<StepDescriptionPlan, string[]>
}
type StepIdentity = { agent?: object; toolStep?: object; toolSet?: object; modelSelection?: unknown }
export type StepContext = AssembleContext & { toolSet?: ToolSet }
export type ProgramSource = Pick<ToolRegistry, 'get' | 'getAll'>
export type ProgramRegistry = ToolRegistry & Pick<PtcToolRegistry, 'bindings' | 'declaredBy'>
type Render = (assembly: PromptAssembly) => Promise<void>
type Projection = (assembly: PromptAssembly) => PromptAssembly
const programSteps = new AsyncLocalStorage<{ step?: ToolStep; exec?: ToolExecution }>()
const steps = new WeakMap<object, WeakMap<object, ToolStep>>()
const selections = new WeakMap<object, WeakMap<object, ToolStep | null>>()
const assemblies = new WeakMap<PromptAssembly, { agent: object; step: ToolStep }>()
const catalogs = new WeakMap<object, { pending: Render[]; wire?: Projection[]; visible?(): ReadonlySet<string> }>()
const standaloneWire = new WeakMap<Context['systemPrompt'], { owners: number; release(): void }>()
const programRoots = new WeakMap<ToolDefinition, { registry: ProgramRegistry; source: ProgramSource; nativeProgram?: ToolDefinition }>()
export function associateProgramRoot(registry: ProgramRegistry, source: ProgramSource, nativeProgram?: ToolDefinition) {
  const entry = registry.get('run_code')!
  const registration = { registry, source, nativeProgram }
  programRoots.set(entry, registration)
  return () => { if (programRoots.get(entry) === registration) programRoots.delete(entry) }
}
export function programRootFor(tools: unknown, agent: unknown) {
  const entry = (tools as Pick<ToolRegistry, 'get'>).get('run_code', agent as object | undefined)
  return entry && programRoots.get(entry)
}
export function withProgramStep<T>(step: ToolStep | undefined, callback: () => T, exec?: ToolExecution) {
  return programSteps.run({ step, exec }, callback)
}
export const activeProgramStep = () => programSteps.getStore()?.step
export const currentToolExecution = () => programSteps.getStore()?.exec

export function projectProgramSource(source: ProgramSource): ProgramSource {
  const visible = (definition: ToolDefinition | undefined, agent?: object) => {
    const step = activeProgramStep()
    if (!step || step.agent !== agent || !definition) return definition
    const original = step.candidates.get(definition.name)
    if (original !== definition || step.status === 'closed' || step.blocksTool?.(definition.name)
      || (step.allowed && !step.allowed.has(definition.name))) return undefined
    return step.projected === undefined ? definition : step.projected.get(definition.name)
  }
  return {
    get: (name, agent) => visible(source.get(name, agent), agent),
    getAll: agent => source.getAll(agent).map(definition => visible(definition, agent)).filter((definition): definition is ToolDefinition => Boolean(definition)),
  }
}
export function executableToolDefinition(tools: unknown, name: string, agent: unknown, toolStep?: HostToolStep): ToolDefinition | undefined {
  if (toolStep && toolStep.agent !== agent) return undefined
  const step = toolStep && toolStepOf(toolStep, agent)
  if (step?.status === 'closed' || (name !== 'run_code' && (step?.blocksTool?.(name)
    || step?.allowed && !step.allowed.has(name) || step?.projected && !step.projected.has(name)))) return undefined
  if (!tools) return undefined
  const source = tools as Pick<ToolRegistry, 'get'>
  const scope = agent as object | undefined
  const current = source.get(name, scope)
  if (current) return !toolStep || toolStep.declares(current) ? current : undefined
  const root = programRootFor(source, scope)
  if (!root || (toolStep && !root.registry.declaredBy(toolStep))) return undefined
  const definition = root.source.get(name, scope)
  if (!definition || (step && step.candidates.get(name) !== definition)) return undefined
  if (step?.status === 'pending') return definition
  const projected = step?.projected === undefined ? definition : step.projected.get(name)
  return !toolStep || root.registry.bindings(scope, toolStep).includes(projected!) ? projected : undefined
}
export const hasToolStep = (toolSet: unknown) => toolSet != null && steps.has(toolSet as object)
export const toolStepOf = (toolSet: unknown, agent: unknown) => toolSet != null && agent != null ? steps.get(toolSet as object)?.get(agent as object) : undefined
/** null 表示同一 selection 对同 Agent 存在歧义；不得改读最新步骤。 */
export function toolStepFor(context: unknown, agent?: unknown) {
  const identity = context as StepIdentity | undefined
  if (agent === undefined) agent = identity?.agent
  if (identity?.toolStep != null) return toolStepOf(identity.toolStep, agent)
  if (identity?.toolSet != null) return toolStepOf(identity.toolSet, agent)
  const selection = identity?.modelSelection
  return selection != null && typeof selection === 'object' && agent != null ? selections.get(selection)?.get(agent as object) : undefined
}
export function toolStepForAssembly(context: AssembleContext | undefined) {
  const step = toolStepFor(context)
  if (step === null) throw new TypeError('prompt-tool: ambiguous tool step')
  return step
}
export function associateToolSelection(selection: unknown, agent: object, step: ToolStep) {
  if (selection == null || typeof selection !== 'object') return
  let agents = selections.get(selection)
  if (agents === undefined) selections.set(selection, agents = new WeakMap<object, ToolStep | null>())
  const previous = agents.get(agent)
  if (previous === undefined) agents.set(agent, step)
  else if (previous !== step) agents.set(agent, null)
}
export function toolStepContext<T>(context: T): T {
  const step = toolStepFor(context)
  return step == null ? context : { ...context, toolStep: step.toolStep, toolSet: step.toolSet, modelSelection: step.modelSelection }
}
export function associateToolAssembly(assembly: PromptAssembly, agent: object, step: ToolStep) { assemblies.set(assembly, { agent, step }) }
export function toolAssemblyContext(assembly: PromptAssembly, context: StepContext): StepContext | undefined {
  const entry = assemblies.get(assembly)
  if (entry === undefined) return context
  if (entry.agent !== context.agent || entry.step.status !== 'sealed') return undefined
  return { ...context, toolStep: entry.step.toolStep, toolSet: entry.step.toolSet, modelSelection: entry.step.modelSelection }
}
export function beginToolCatalog(context: AssembleContext) { catalogs.set(context, { pending: [] }) }
export function installStandaloneToolWire(ctx: Context): () => void {
  const install = (service: Context['systemPrompt']) => {
    service = (service as typeof service & { [key: symbol]: typeof service | undefined })[symbols.original] ?? service
    let state = standaloneWire.get(service)
    if (state === undefined) {
      const original = service.assemble
      const assemble = function (this: typeof service, context: AssembleContext = {}) {
        if (current.owners === 0 || catalogs.has(context)) return Reflect.apply(original, this, [context])
        const captured = { ...context }
        beginToolCatalog(captured)
        return Promise.resolve(Reflect.apply(original, this, [captured])).then(assembly => settleToolWire(assembly, captured))
      }
      const descriptor = Object.getOwnPropertyDescriptor(service, 'assemble')
      const current = state = { owners: 0, release() {
        if (service.assemble !== assemble) return
        if (descriptor === undefined) delete (service as Partial<typeof service>).assemble
        else Object.defineProperty(service, 'assemble', descriptor)
      } }
      Object.defineProperty(service, 'assemble', { value: assemble, configurable: true, writable: true })
      standaloneWire.set(service, state)
    }
    state.owners++
    return () => {
      if (--state.owners !== 0) return
      standaloneWire.delete(service)
      state.release()
    }
  }
  const service = ctx.get('systemPrompt')
  if (service !== undefined) return install(service)
  const dependency = ctx.inject(['systemPrompt'], child => install(child.systemPrompt))
  return () => dependency.dispose()
}
export function deferToolWire(context: unknown, project: Projection) {
  const frame = catalogs.get(context as object)
  if (frame !== undefined) (frame.wire ??= []).push(project)
}
export function settleToolWire(assembly: PromptAssembly, context: AssembleContext) {
  const frame = catalogs.get(context)
  if (frame?.wire === undefined) return assembly
  const projections = frame.wire
  frame.wire = undefined
  for (const project of projections) assembly = project(assembly)
  return assembly
}
export function deferToolCatalog(context: AssembleContext, render: Render) {
  const frame = catalogs.get(context)
  if (frame === undefined) return false
  frame.pending.push(render)
  return true
}
export async function settleToolCatalog(assembly: PromptAssembly, context: AssembleContext) {
  const frame = catalogs.get(context)
  if (frame === undefined) return
  const tools = assembly.tools?.map(tool => tool.name) ?? []
  const sdk = assembly.sections.filter(section => !section.retire && (section.name === SDK_SECTION_NAME || section.name.startsWith(OPTIONAL_SDK_PREFIX)))
    .map(section => section.text)
  let names: ReadonlySet<string> | undefined
  frame.visible = () => names ??= new Set([...tools, ...sdk.flatMap(sdkToolNames)])
  for (const render of frame.pending) await render(assembly)
  frame.pending.length = 0
}
export function toolCatalogNames(context: unknown): ReadonlySet<string> | null | undefined {
  if (Object.hasOwn(context ?? {}, 'toolCatalogNames')) return (context as { toolCatalogNames?: ReadonlySet<string> | null }).toolCatalogNames
  const step = toolStepFor(context)
  if (step?.projected !== undefined && step.status !== 'closed') return new Set(step.projected.keys())
  const visible = catalogs.get(context as object)?.visible
  if (visible !== undefined) return step?.allowed ?? visible()
  if (step !== undefined) return step?.status === 'sealed' ? step.allowed : null
  return undefined
}
export function associateToolStep(original: object, wrapped: object, agent: object, step: ToolStep) {
  for (const identity of [original, wrapped]) {
    let agents = steps.get(identity)
    if (agents === undefined) steps.set(identity, agents = new WeakMap<object, ToolStep>())
    agents.set(agent, step)
  }
}

export function toolScopeReady(snapshot: ReturnType<typeof toolScopeSnapshot> | undefined,
  report: (state: 'waiting' | 'unavailable', detail: string) => void, subject: string): snapshot is ReturnType<typeof toolScopeSnapshot> {
  if (snapshot?.complete) return true
  if (!snapshot) report('waiting', '等待宿主选择 Native 或 PTC 工具根')
  else report('unavailable', '宿主未公开当前 PTC 绑定，无法核对' + subject)
  return false
}

export function toolScopeSnapshot(tools: Context['tools'], agent?: object) {
  const program = programRootFor(tools, agent)
  if (program) return { visible: program.source.getAll(agent), complete: true }
  const visible = tools.getAll(agent)
  return { visible, complete: !visible.some(tool => tool.name === 'run_code') }
}
