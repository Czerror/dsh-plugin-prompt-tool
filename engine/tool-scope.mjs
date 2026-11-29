import { AsyncLocalStorage } from 'node:async_hooks'
import { symbols } from '@deepseek-ai/cordis'
import { SDK_SECTION_NAME, sdkToolNames } from './sdk-strip.mjs'

const programSteps = new AsyncLocalStorage()
const steps = new WeakMap()
const selections = new WeakMap()
const assemblies = new WeakMap()
const catalogs = new WeakMap()
const standaloneWire = new WeakMap()
// 每个 PTC 入口对应拥有它的根，供装配和嵌套调用核对同一步的绑定身份。
const programRoots = new WeakMap()
export function associateProgramRoot(registry, source) {
  const entry = registry.get('run_code')
  programRoots.set(entry, { registry, source })
  const registration = programRoots.get(entry)
  return () => { if (programRoots.get(entry) === registration) programRoots.delete(entry) }
}
export function programRootFor(tools, agent) {
  return programRoots.get(tools.get('run_code', agent))
}
export function withProgramStep(step, callback, exec) {
  return programSteps.run({ step, exec }, callback)
}
export const activeProgramStep = () => programSteps.getStore()?.step
export const currentToolExecution = () => programSteps.getStore()?.exec

// The host passes this source to its own root. Identify tools by their current
// definition even after a captured step, so removal or replacement is immediate.
export function projectProgramSource(source) {
  const visible = (definition, agent) => {
    const step = activeProgramStep()
    if (!step || step.agent !== agent || !definition) return definition
    const original = step.candidates.get(definition.name)
    if (original !== definition || step.status === 'closed' || step.blocksTool?.(definition.name)
      || (step.allowed && !step.allowed.has(definition.name))) return undefined
    return step.projected === undefined ? definition : step.projected.get(definition.name)
  }
  return {
    get: (name, agent) => visible(source.get(name, agent), agent),
    getAll: agent => source.getAll(agent).map(definition => visible(definition, agent)).filter(Boolean),
  }
}
export function executableToolDefinition(tools, name, agent, toolStep) {
  if (toolStep && toolStep.agent !== agent) return undefined
  const step = toolStep && toolStepOf(toolStep, agent)
  if (step?.status === 'closed' || (name !== 'run_code' && (step?.blocksTool?.(name)
    || step?.allowed && !step.allowed.has(name) || step?.projected && !step.projected.has(name)))) return undefined
  if (!tools) return undefined
  const current = tools.get(name, agent)
  if (current) return !toolStep || toolStep.declares(current) ? current : undefined
  const root = programRootFor(tools, agent)
  if (!root || (toolStep && !root.registry.declaredBy(toolStep))) return undefined
  const definition = root.source.get(name, agent)
  if (!definition || (step && step.candidates.get(name) !== definition)) return undefined
  if (step?.status === 'pending') return definition
  const projected = step?.projected === undefined ? definition : step.projected.get(name)
  return !toolStep || root.registry.bindings(agent, toolStep).includes(projected) ? projected : undefined
}
export const hasToolStep = toolSet => toolSet != null && steps.has(toolSet)
export const toolStepOf = (toolSet, agent) => toolSet != null && agent != null ? steps.get(toolSet)?.get(agent) : undefined
export function toolStepFor(context, agent = context?.agent) {
  if (context?.toolStep != null) return toolStepOf(context.toolStep, agent)
  if (context?.toolSet != null) return toolStepOf(context.toolSet, agent)
  const selection = context?.modelSelection
  return selection != null && typeof selection === 'object' && agent != null ? selections.get(selection)?.get(agent) : undefined
}
export function associateToolSelection(selection, agent, step) {
  if (selection == null || typeof selection !== 'object') return
  let agents = selections.get(selection)
  if (agents === undefined) selections.set(selection, agents = new WeakMap())
  const previous = agents.get(agent)
  // 歧义不随 dispose 恢复：同一旧选择不能在释放后意外指向另一步。
  if (previous === undefined) agents.set(agent, step)
  else if (previous !== step) agents.set(agent, null)
}
export function toolStepContext(context) {
  const step = toolStepFor(context)
  return step == null ? context : { ...context, toolStep: step.toolStep, toolSet: step.toolSet, modelSelection: step.modelSelection }
}
export function associateToolAssembly(assembly, agent, step) { assemblies.set(assembly, { agent, step }) }
export function toolAssemblyContext(assembly, context) {
  const entry = assemblies.get(assembly)
  if (entry === undefined) return context
  if (entry.agent !== context.agent || entry.step.status !== 'sealed') return undefined
  return { ...context, toolStep: entry.step.toolStep, toolSet: entry.step.toolSet, modelSelection: entry.step.modelSelection }
}
// 目录正文只读，等所有工具面动作结算后重算；其它模板不重复求值。
export function beginToolCatalog(context) { catalogs.set(context, { pending: [] }) }
/** 独立动作可从原服务装配，连同从 Cordis 属性获取的受管入口一起复用当前投影。 */
export function installStandaloneToolWire(ctx) {
  const install = service => {
    service = service[symbols.original] ?? service
    let state = standaloneWire.get(service)
    if (state === undefined) {
      const original = service.assemble
      state = { owners: 0 }
      const current = state
      const assemble = function (context = {}) {
        if (current.owners === 0 || catalogs.has(context)) return Reflect.apply(original, this, [context])
        const captured = { ...context }
        beginToolCatalog(captured)
        return Promise.resolve(Reflect.apply(original, this, [captured])).then(assembly => settleToolWire(assembly, captured))
      }
      const descriptor = Object.getOwnPropertyDescriptor(service, 'assemble')
      state.release = () => {
        if (service.assemble !== assemble) return
        if (descriptor === undefined) delete service.assemble
        else Object.defineProperty(service, 'assemble', descriptor)
      }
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
export function deferToolWire(context, project) {
  const frame = catalogs.get(context)
  if (frame !== undefined) (frame.wire ??= []).push(project)
}
export function settleToolWire(assembly, context) {
  const frame = catalogs.get(context)
  const projections = frame?.wire
  if (projections === undefined) return assembly
  frame.wire = undefined
  for (const project of projections) assembly = project(assembly)
  return assembly
}
export function deferToolCatalog(context, render) {
  const frame = catalogs.get(context)
  if (frame === undefined) return false
  frame.pending.push(render)
  return true
}
export async function settleToolCatalog(assembly, context) {
  const frame = catalogs.get(context)
  if (frame === undefined) return
  // 裸装配的 SDK 只用于展示；步骤权限仍只取原集合，不从 SDK 文本反推。
  frame.visible = new Set([...(assembly.tools?.map(tool => tool.name) ?? []),
    ...assembly.sections.filter(section => section.name === SDK_SECTION_NAME).flatMap(section => sdkToolNames(section.text)),
  ])
  for (const render of frame.pending) await render(assembly)
  frame.pending.length = 0
}
export function toolCatalogNames(context) {
  if (Object.hasOwn(context ?? {}, 'toolCatalogNames')) return context.toolCatalogNames
  const step = toolStepFor(context)
  if (step?.projected !== undefined && step.status !== 'closed') return new Set(step.projected.keys())
  if (catalogs.get(context)?.visible !== undefined) return step?.allowed ?? catalogs.get(context).visible
  if (step !== undefined) return step?.status === 'sealed' ? step.allowed : null
  return undefined
}
export function associateToolStep(original, wrapped, agent, step) {
  for (const identity of [original, wrapped]) {
    let agents = steps.get(identity)
    if (agents === undefined) steps.set(identity, agents = new WeakMap())
    agents.set(agent, step)
  }
}

export function toolScopeSnapshot(tools, agent) {
  const program = programRootFor(tools, agent)
  if (program) return { visible: program.source.getAll(agent), complete: true }
  const visible = tools.getAll(agent)
  return { visible, complete: !visible.some(tool => tool.name === 'run_code') }
}
