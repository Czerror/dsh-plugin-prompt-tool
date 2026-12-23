import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext, PromptAssembly, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tool-subagent'
import type { ToolBatchInput, ToolDefinition, ToolGuard, ToolStep as HostToolStep } from '@deepseek-ai/dsh-tools'
import type { StepContext, ToolStep } from './tool-scope.ts'
import { activeProgramStep, associateToolStep, associateToolSelection, associateToolAssembly, beginToolCatalog, currentToolExecution, settleToolCatalog, settleToolWire, toolAssemblyContext, programRootFor, withProgramStep, hasToolStep, toolStepFor, toolStepOf } from './tool-scope.ts'
import { symbols } from '@deepseek-ai/cordis'
import { installRegistryRoots } from './tool-registry-root.ts'
import { delegateNamesFor, toolDependenciesReady } from './tool-definition.ts'
import { SDK_SECTION_NAME, stripSdkDeclarations } from './sdk-strip.ts'
import { createSdkSections } from './sdk-sections.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { applySubagentDepthContexts } from './subagent-params.ts'
import { applyAcceptedContextReplacements, applyToolDescriptions } from './actions/assembly.ts'
import { withDelegationDepthContext } from './delegation-limits.ts'
import { installSkillDescriptionProjection, settleSkillDescriptions } from './tool-metadata.ts'
import { normalizeMessageShapeAssembly } from './message-shape-guards.ts'
import { compactMcpCatalogs, describeMcpLoaders } from './mcp-discovery.ts'
import { cordisRoot } from './shared.ts'

interface AssemblyOwner {
  knows(agent: Agent): boolean
  ensureFresh(agent: Agent): Promise<void>
  assemble(context: AssembleContext, invoke: () => Promise<PromptAssembly>): Promise<PromptAssembly>
  prepareToolSurface?(context: AssembleContext): Promise<void> | void
  settlePresentation(assembly: PromptPresentation, context: AssembleContext): Promise<PromptPresentation>
  settle(assembly: PromptAssembly, context: AssembleContext): Promise<PromptAssembly>
}
interface AssemblyCall {
  agent: Agent
  step?: ToolStep
  signal?: AbortSignal
  context?: StepContext
  method: Context['systemPrompt']['assemble']
  settlePresentation(presentation: PromptPresentation): Promise<PromptPresentation>
}
const installations = new WeakMap<Context, ReturnType<typeof createInstallation>>()
const guardedRoots = new WeakSet<Context>()
export function hasToolStepAssembly(ctx: Context, agent: Agent) {
  const installation = installations.get(cordisRoot(ctx) as Context)
  return installation !== undefined && [...installation.owners].some(owner => owner.knows(agent))
}
const unavailable = () => Object.assign(new Error('prompt-tool: tool step is pending or closed'), { code: 'TOOL_STEP_UNAVAILABLE' })
const guardToolStep: ToolGuard = exec => {
  const step = toolStepOf(exec.toolStep, exec.agent)
  if (hasToolStep(exec.toolStep) && step?.status !== 'sealed') return unavailable().message
  if (step?.nativeProgram && !exec.parent && exec.definition !== step.nativeProgram) return 'prompt-tool: call tools through run_code'
  if (step?.blocksTool?.(exec.name, exec)) return 'prompt-tool: tool is outside the sealed step'
  if (step?.candidates.has(exec.name) && step.projected !== undefined && exec.name !== 'run_code' && !step.projected.has(exec.name)) return 'prompt-tool: tool is outside the sealed step'
  return undefined
}

export function installToolStepAssembly(ctx: Context, options: AssemblyOwner) {
  const root = cordisRoot(ctx) as Context
  if (!guardedRoots.has(root)) {
    guardedRoots.add(root)
    root.inject(['tools'], child => { child.tools.guard(guardToolStep) })
  }
  let installation = installations.get(root)
  if (installation === undefined) {
    installation = createInstallation(root)
    installations.set(root, installation)
  }
  installation.owners.add(options)
  return () => {
    if (!installation.owners.delete(options)) return
    if (installation.owners.size !== 0) return
    installation.dispose()
    installations.delete(root)
  }
}

function installUltraDelegation(ctx: Context) {
  type Frame = Pick<Parameters<Events['agent/request']>[0], 'turn' | 'step' | 'signal'> & { surface: ToolStep }
  const prepared = new WeakMap<object, Frame>()
  const requests = new AsyncLocalStorage<{ surface?: ToolStep }>()
  const offStep = ctx.on('agent/pre-step', (payload, next) => {
    const { agent, turn, step, signal, modelSelection } = payload
    prepared.delete(agent)
    if (modelSelection?.provider !== 'openai-codex' || modelSelection.reasoningEffort !== 'ultra') return next()
    const surface = toolStepFor(payload)
    const binding = surface?.projected?.get('subagent')
    if (surface?.status === 'sealed' && binding?.host === 'independent' && binding.guidance?.section === 'tool:subagent') {
      prepared.set(agent, { surface, turn, step, signal })
    }
    return next()
  }, { global: true, prepend: true })
  const offRequest = ctx.on('agent/request', ({ agent, turn, step, signal }, next) => {
    const frame = prepared.get(agent)
    if (!frame || frame.turn !== turn || frame.step !== step || frame.signal !== signal) return next()
    const request: { surface?: ToolStep } = { surface: frame.surface }
    return requests.run(request, async () => {
      try { return await next() }
      finally { request.surface = undefined }
    })
  }, { global: true, prepend: true })
  const offStatus = ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') prepared.delete(agent)
  }, { global: true })
  const hook = ctx.inject(['tools'], child => {
    const tools: Context['tools'] = Reflect.get(child.tools, symbols.original)
    const saved = Object.getOwnPropertyDescriptor(tools, 'get')
    if (saved ? !saved.configurable : !Object.isExtensible(tools)) return
    const original = tools.get
    const lookup = function (this: Context['tools'], name: string, agent?: object & { ctx?: Context }) {
      const entry = original.call(this, name, agent)
      if (entry !== undefined || name !== 'subagent' || !agent || Reflect.get(this, symbols.caller) !== agent.ctx) return entry
      const frame = prepared.get(agent)
      if (!frame || frame.signal.aborted || frame.surface.status !== 'sealed') return undefined
      const executing = currentToolExecution()?.name === 'run_code' && activeProgramStep() === frame.surface
      if (!executing && requests.getStore()?.surface !== frame.surface) return undefined
      const program = programRootFor(this, agent)
      const { toolStep, candidates, projected } = frame.surface
      if (!program?.registry.declaredBy(toolStep) || program.source.get(name, agent) !== candidates.get(name)) return undefined
      return projected!.get(name)
    }
    Object.defineProperty(tools, 'get', { configurable: true, writable: true, value: lookup })
    child.effect(() => () => {
      if (tools.get !== lookup) return
      if (saved) Object.defineProperty(tools, 'get', saved)
      else delete (tools as Partial<typeof tools>).get
    })
  })
  return () => { offStep(); offRequest(); offStatus(); requests.disable(); void hook.dispose() }
}

function createInstallation(ctx: Context) {
  const releaseUltra = installUltraDelegation(ctx)
  const releaseRegistryRoots = installRegistryRoots(ctx)
  const releaseSkillDescriptions = installSkillDescriptionProjection(ctx)
  const owners = new Set<AssemblyOwner>()
  const snapshots = new WeakMap<ToolStep, PromptAssembly>()
  const settling = new WeakMap<ToolStep, Promise<PromptAssembly>>()
  const assemblyCalls = new AsyncLocalStorage<AssemblyCall>()
  const sdkSections = createSdkSections()
  let active = true
  const offExecute = ctx.on('tools/execute', (exec, next) => withProgramStep(toolStepOf(exec.toolStep, exec.agent), next, exec), { global: true, prepend: true })
  const offPresentation = ctx.on('system-prompt/assemble', (_assembly, context, next) => {
    const current = assemblyCalls.getStore()
    if (current === undefined || current.context !== context) return next()
    return Promise.resolve(next()).then(current.settlePresentation)
  }, { global: true, prepend: true })
  const selected = (agent: Agent) => [...owners].filter(owner => owner.knows(agent))
  const attach = (toolStep: HostToolStep, context: StepContext, tools: Context['tools']) => {
    if (toolStep.agent !== context.agent) throw unavailable()
    const existing = toolStepOf(toolStep, context.agent)
    if (existing) return existing
    const agent = context.agent
    const selectedProgram = programRootFor(tools, agent)
    const program = selectedProgram?.registry.declaredBy(toolStep) ? selectedProgram : undefined
    const opaqueProgram = !program && toolStep.declarations.some(tool => tool.name === 'run_code')
    const definitions = program?.nativeProgram ? toolStep.declarations.filter(tool => tool !== program.nativeProgram)
      : program ? program.source.getAll(agent) : toolStep.declarations
    const candidates = new Map(definitions.map(definition => [definition.name, definition]))
    let status: ToolStep['status'] = 'pending'
    const step: ToolStep = {
      agent, toolStep, candidates, catalogComplete: !opaqueProgram, nativeProgram: program?.nativeProgram,
      originalToolSet: { view: scope => scope === agent ? candidates : new Map<string, ToolDefinition>() },
      modelSelection: context.modelSelection && Object.freeze({ ...context.modelSelection }),
      get status() { return active ? status : 'closed' },
      set status(value) { status = value },
      toolSet: { view(scope) {
        const view = new Map<string, ToolDefinition>()
        if (!active || status === 'closed' || scope !== agent) return view
        const native = program && !program.nativeProgram ? undefined : new Map(tools.getAll(scope).map(tool => [tool.name, tool]))
        for (const [name, definition] of candidates) {
          if ((step.allowed && !step.allowed.has(name)) || step.blocksTool?.(name)) continue
          const live = native ? native.get(name) : program!.source.get(name, scope)
          if (live === definition && toolDependenciesReady(tools, definition, agent, toolStep)) view.set(name, definition)
        }
        return view
      } },
    }
    associateToolStep(toolStep, step.toolSet, agent, step)
    associateToolSelection(context.modelSelection, agent, step)
    return step
  }
  const off = ctx.on('internal/get', (_caller, name, _error, next) => {
    const service: object | undefined = next()
    if ((name !== 'tools' && name !== 'systemPrompt' && name !== 'subagents') || service === undefined) return service
    return new Proxy(service, { get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (name === 'subagents' && property === 'startActivation') return (spec: Parameters<Context['subagents']['startActivation']>[0]) => {
        const start = value as Context['subagents']['startActivation']
        const exec = currentToolExecution()
        if (exec !== undefined) {
          const step = toolStepOf(exec.toolStep, exec.agent)
          const entry = step?.subagentParams?.find(entry => entry.tool === exec.name && entry.provider === spec.provider)
          if (entry !== undefined && spec.parent === exec.agent) {
            if (step?.status !== 'sealed') throw unavailable()
            exec.signal.throwIfAborted()
            if ((target as Context['subagents']).getProvider(spec.provider)?.capabilities?.depthLimit !== true) throw new Error('prompt-tool: delegation provider no longer supports depth limits')
            return Reflect.apply(start, target, [{ ...spec, maxDepth: entry.maxDepth }])
          }
        }
        return Reflect.apply(start, target, [spec])
      }
      if (name === 'tools' && property === 'execute') return async (input: ToolBatchInput) => {
        const step = toolStepOf(input.toolStep, input.agent)
        if (hasToolStep(input.toolStep) && step?.status !== 'sealed') throw unavailable()
        return Reflect.apply(value as Context['tools']['execute'], target, [input])
      }
      if (name === 'systemPrompt' && property === 'refreshContext') return (assembly: PromptAssembly, context: StepContext = {}) => {
        const captured = toolAssemblyContext(assembly, context)
        if (captured === undefined) throw unavailable()
        const step = toolStepOf(captured.toolSet, captured.agent)
        const original = withDelegationDepthContext(captured, step, () => Reflect.apply(value as Context['systemPrompt']['refreshContext'], target, [assembly, captured]))
        const refreshed = normalizeMessageShapeAssembly(applyAcceptedContextReplacements(applySubagentDepthContexts(original, captured, step), step), captured, step)
        if (step !== undefined) associateToolAssembly(refreshed, captured.agent!, step)
        return refreshed
      }
      if (name !== 'systemPrompt' || property !== 'assemble') return value
      const method = value as Context['systemPrompt']['assemble']
      return async (context: StepContext = {}): Promise<PromptAssembly> => {
        const { agent, signal } = context
        if (agent === undefined) return Reflect.apply(method, target, [context])
        const current = selected(agent)
        if (current.length === 0) return Reflect.apply(method, target, [context])
        const step = context.toolStep && attach(context.toolStep, context, ctx.get('tools')!)
        const wrapped = step?.toolSet
        try { signal?.throwIfAborted() } catch (error) { if (step) step.status = 'closed'; throw error }
        if (step?.status === 'closed') throw unavailable()
        if (step?.status === 'sealed') return snapshots.get(step)!
        const forwarding = assemblyCalls.getStore()
        if (active && forwarding?.context !== undefined && forwarding.agent === agent && forwarding.step === step) {
          if (forwarding.method === method) throw unavailable()
          forwarding.signal?.throwIfAborted()
          const captured = forwarding.context
          if (context !== captured || step !== undefined && (context.toolSet !== wrapped || context.modelSelection !== step.modelSelection)) {
            const adapted = { ...context, ...(step === undefined ? {} : { toolSet: wrapped, modelSelection: step.modelSelection }) }
            for (const key of Reflect.ownKeys(captured)) if (!Object.hasOwn(adapted, key)) delete captured[key as keyof StepContext]
            Object.defineProperties(captured, Object.getOwnPropertyDescriptors(adapted))
          }
          return Reflect.apply(method, target, [captured])
        }
        const pending = step && settling.get(step)
        if (pending !== undefined) return pending
        const run = async () => {
          try {
            signal?.throwIfAborted()
            for (const owner of current) await owner.ensureFresh(agent)
            const opaqueAliases = step?.catalogComplete === false ? delegateNamesFor(agent) : undefined
            if (opaqueAliases?.size) step!.blocksTool = name => opaqueAliases.has(name)
            const captured = { ...context, ...(step === undefined ? {} : { toolSet: wrapped, modelSelection: step.modelSelection }) }
            const checkAbort = () => { signal?.throwIfAborted(); captured.signal?.throwIfAborted() }
            let presentationWork: Promise<PromptPresentation> | undefined
            const settlePresentation = (presentation: PromptPresentation) => presentationWork ??= (async () => {
              for (const owner of current) {
                checkAbort()
                if (!active || step?.status === 'closed') throw unavailable()
                presentation = await owner.settlePresentation(presentation, captured)
              }
              checkAbort()
              if (opaqueAliases?.size) {
                presentation = { ...presentation, sections: presentation.sections.map(section => {
                  if (section.name !== SDK_SECTION_NAME || typeof section.text !== 'string') return section
                  const text = stripSdkDeclarations(section.text, opaqueAliases)
                  return text === section.text ? section : { ...section, text }
                }) }
              }
              return normalizeMessageShapeAssembly(compactMcpCatalogs(presentation, step), captured, step)
            })()
            beginToolCatalog(captured)
            const invoke = async (index: number): Promise<PromptAssembly> => {
              if (index !== current.length) return current[index]!.assemble(captured, () => invoke(index + 1))
              for (const owner of current) await owner.prepareToolSurface?.(captured)
              if (step) {
                step.projected = describeMcpLoaders(step, applyToolDescriptions(step.toolSet.view(agent), step.toolDescriptions))
                step.allowed ??= new Set(step.projected.keys())
              }
              await settleSkillDescriptions(ctx, captured)
              checkAbort()
              if (!active || step?.status === 'closed') throw unavailable()
              const optional = step ? sdkSections.prepare(step) : new Set<string>()
              const forwarding: AssemblyCall = { agent, step, signal, context: captured, method,
                settlePresentation: async presentation => sdkSections.present(await settlePresentation(presentation), captured, optional) }
              try { return await assemblyCalls.run(forwarding, () =>
                withProgramStep(step, () => withDelegationDepthContext(captured, step, () => Reflect.apply(method, target, [captured])))) }
              finally { forwarding.context = undefined }
            }
            let final = await invoke(0)
            if (presentationWork === undefined) final = await settlePresentation(final) as PromptAssembly
            else await presentationWork
            final = settleToolWire(final, captured)
            if (step?.nativeProgram) {
              final = { ...final, tools: final.tools.filter(tool => tool.name === 'run_code') }
            }
            if (step && !step.toolStep.declarations.some(tool => tool.name === 'run_code')) {
              const projected = step.projected!
              final = { ...final, tools: final.tools.filter(tool => projected.has(tool.name)).map(tool => {
                const definition = projected.get(tool.name)!
                return definition === step.candidates.get(tool.name) ? tool
                  : { ...tool, description: definition.description, parameters: definition.parameters }
              }) }
            }
            for (const owner of current) {
              checkAbort()
              final = await owner.settle(final, captured)
            }
            final = applySubagentDepthContexts(final, captured, step)
            final = normalizeMessageShapeAssembly(final, captured, step)
            checkAbort()
            await settleToolCatalog(final, captured)
            checkAbort()
            if (step !== undefined) {
              if (step.status === 'closed') throw unavailable()
              if (step.contextReplacements !== undefined) Object.freeze(step.contextReplacements)
              if (step.toolDescriptions !== undefined) Object.freeze(step.toolDescriptions)
              if (step.skillDescriptions !== undefined) Object.freeze(step.skillDescriptions)
              step.status = 'sealed'
              snapshots.set(step, final)
              associateToolAssembly(final, agent, step)
            }
            return final
          } catch (error) { if (step) step.status = 'closed'; throw error }
        }
        const result = run()
        if (step !== undefined) settling.set(step, result)
        return result
      }
    } })
  }, { global: true })
  return { owners, dispose() { active = false; off(); offExecute(); offPresentation(); sdkSections.dispose(); releaseUltra(); releaseSkillDescriptions(); releaseRegistryRoots() } }
}
