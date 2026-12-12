import { activeProgramStep, associateToolStep, associateToolSelection, associateToolAssembly, beginToolCatalog, currentToolExecution, settleToolCatalog, settleToolWire, toolAssemblyContext, programRootFor, withProgramStep, hasToolStep, toolStepFor, toolStepOf } from './tool-scope.mjs'
import { symbols } from '@deepseek-ai/cordis'
import { installRegistryRoots } from './tool-registry-root.mjs'
import { delegateNamesFor, toolDependenciesReady } from './tool-definition.mjs'
import { SDK_SECTION_NAME, stripSdkDeclarations } from './sdk-strip.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { applySubagentDepthContexts } from './subagent-params.mjs'
import { applyAcceptedContextReplacements, applyToolDescriptions } from './actions/assembly.mjs'
import { withDelegationDepthContext } from './delegation-limits.mjs'
import { installSkillDescriptionProjection, settleSkillDescriptions } from './tool-metadata.mjs'
import { normalizeMessageShapeAssembly } from './message-shape-guards.mjs'
import { cordisRoot } from './shared.mjs'

const installations = new WeakMap()
const guardedRoots = new WeakSet()
const unavailable = () => Object.assign(new Error('prompt-tool: tool step is pending or closed'), { code: 'TOOL_STEP_UNAVAILABLE' })
const guardToolStep = exec => {
  const step = toolStepOf(exec.toolStep, exec.agent)
  if (hasToolStep(exec.toolStep) && step?.status !== 'sealed') return unavailable().message
  if (step?.blocksTool?.(exec.name, exec)) return 'prompt-tool: tool is outside the sealed step'
  if (step?.candidates.has(exec.name) && step.projected !== undefined && exec.name !== 'run_code' && !step.projected.has(exec.name)) return 'prompt-tool: tool is outside the sealed step'
  return undefined
}

export function installToolStepAssembly(ctx, options) {
  const root = cordisRoot(ctx)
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

function installUltraDelegation(ctx) {
  const prepared = new WeakMap()
  const requests = new AsyncLocalStorage()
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
    const request = { surface: frame.surface }
    return requests.run(request, async () => {
      try { return await next() }
      finally { request.surface = undefined }
    })
  }, { global: true, prepend: true })
  const offStatus = ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') prepared.delete(agent)
  }, { global: true })
  const hook = ctx.inject(['tools'], child => {
    const tools = child.tools[symbols.original]
    const saved = Object.getOwnPropertyDescriptor(tools, 'get')
    if (saved ? !saved.configurable : !Object.isExtensible(tools)) return
    const original = tools.get
    const lookup = function (name, agent) {
      const entry = original.call(this, name, agent)
      if (entry !== undefined || name !== 'subagent' || !agent || this[symbols.caller] !== agent.ctx) return entry
      const frame = prepared.get(agent)
      if (!frame || frame.signal.aborted || frame.surface.status !== 'sealed') return undefined
      const executing = currentToolExecution()?.name === 'run_code' && activeProgramStep() === frame.surface
      if (!executing && requests.getStore()?.surface !== frame.surface) return undefined
      const program = programRootFor(this, agent)
      const { toolStep, candidates, projected } = frame.surface
      if (!program?.registry.declaredBy(toolStep) || program.source.get(name, agent) !== candidates.get(name)) return undefined
      return projected.get(name)
    }
    Object.defineProperty(tools, 'get', { configurable: true, writable: true, value: lookup })
    child.effect(() => () => {
      if (tools.get !== lookup) return
      if (saved) Object.defineProperty(tools, 'get', saved)
      else delete tools.get
    })
  })
  return () => { offStep(); offRequest(); offStatus(); requests.disable(); void hook.dispose() }
}

function createInstallation(ctx) {
  const releaseUltra = installUltraDelegation(ctx)
  const releaseRegistryRoots = installRegistryRoots(ctx)
  const releaseSkillDescriptions = installSkillDescriptionProjection(ctx)
  const owners = new Set()
  const snapshots = new WeakMap()
  const settling = new WeakMap()
  const assemblyCalls = new AsyncLocalStorage()
  let active = true
  const offExecute = ctx.on('tools/execute', (exec, next) => withProgramStep(toolStepOf(exec.toolStep, exec.agent), next, exec), { global: true, prepend: true })
  const offPresentation = ctx.on('system-prompt/assemble', (_assembly, context, next) => {
    const current = assemblyCalls.getStore()
    if (current === undefined || current.context !== context) return next()
    return Promise.resolve(next()).then(current.settlePresentation)
  }, { global: true, prepend: true })
  const selected = agent => [...owners].filter(owner => owner.knows(agent))
  const attach = (toolStep, context, tools) => {
    if (toolStep.agent !== context.agent) throw unavailable()
    let step = toolStepOf(toolStep, context.agent)
    if (step) return step
    const agent = context.agent
    const selectedProgram = programRootFor(tools, agent)
    const program = selectedProgram?.registry.declaredBy(toolStep) ? selectedProgram : undefined
    const opaqueProgram = !program && toolStep.declarations.some(tool => tool.name === 'run_code')
    const definitions = program ? program.source.getAll(agent) : toolStep.declarations
    const candidates = new Map(definitions.map(definition => [definition.name, definition]))
    let status = 'pending'
    step = {
      agent, toolStep, candidates, catalogComplete: !opaqueProgram,
      originalToolSet: { view: scope => scope === agent ? candidates : new Map() },
      modelSelection: context.modelSelection && Object.freeze({ ...context.modelSelection }),
      get status() { return active ? status : 'closed' },
      set status(value) { status = value },
      toolSet: { view(scope) {
        if (!active || status === 'closed' || scope !== agent) return new Map()
        const view = new Map()
        const native = program ? undefined : new Map(tools.getAll(scope).map(tool => [tool.name, tool]))
        for (const [name, definition] of candidates) {
          if ((step.allowed && !step.allowed.has(name)) || step.blocksTool?.(name)) continue
          const live = program ? program.source.get(name, scope) : native.get(name)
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
    const service = next()
    if ((name !== 'tools' && name !== 'systemPrompt' && name !== 'subagents') || service === undefined) return service
    return new Proxy(service, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (name === 'subagents' && property === 'startActivation') return spec => {
        const exec = currentToolExecution()
        const step = exec === undefined ? undefined : toolStepOf(exec.toolStep, exec.agent)
        const entry = step?.subagentParams?.find(entry => entry.tool === exec.name && entry.provider === spec.provider)
        if (entry === undefined || spec.parent !== exec.agent) return Reflect.apply(value, target, [spec])
        if (step.status !== 'sealed') throw unavailable()
        exec.signal.throwIfAborted()
        if (target.getProvider(spec.provider)?.capabilities?.depthLimit !== true) throw new Error('prompt-tool: delegation provider no longer supports depth limits')
        return Reflect.apply(value, target, [{ ...spec, maxDepth: entry.maxDepth }])
      }
      if (name === 'tools' && property === 'execute') return async input => {
        const step = toolStepOf(input.toolStep, input.agent)
        if (hasToolStep(input.toolStep) && step?.status !== 'sealed') throw unavailable()
        return Reflect.apply(value, target, [input])
      }
      if (name === 'systemPrompt' && property === 'refreshContext') return (assembly, context = {}) => {
        const captured = toolAssemblyContext(assembly, context)
        if (captured === undefined) throw unavailable()
        const step = toolStepOf(captured.toolSet, captured.agent)
        const original = withDelegationDepthContext(captured, step, () => Reflect.apply(value, target, [assembly, captured]))
        const refreshed = normalizeMessageShapeAssembly(applyAcceptedContextReplacements(applySubagentDepthContexts(original, captured, step), step), captured, step)
        if (step !== undefined) associateToolAssembly(refreshed, captured.agent, step)
        return refreshed
      }
      if (name !== 'systemPrompt' || property !== 'assemble') return value
      return async (context = {}) => {
        const { agent, signal } = context
        const current = agent === undefined ? [] : selected(agent)
        if (current.length === 0) return Reflect.apply(value, target, [context])
        const step = context.toolStep && attach(context.toolStep, context, ctx.get('tools'))
        const wrapped = step?.toolSet
        try { signal?.throwIfAborted() } catch (error) { if (step) step.status = 'closed'; throw error }
        if (step?.status === 'closed') throw unavailable()
        if (step?.status === 'sealed') return snapshots.get(step)
        const forwarding = assemblyCalls.getStore()
        if (active && forwarding?.context !== undefined && forwarding.agent === agent && forwarding.step === step) {
          if (forwarding.method === value) throw unavailable()
          forwarding.signal?.throwIfAborted()
          const captured = forwarding.context
          if (context !== captured || step !== undefined && (context.toolSet !== wrapped || context.modelSelection !== step.modelSelection)) {
            const adapted = { ...context, ...(step === undefined ? {} : { toolSet: wrapped, modelSelection: step.modelSelection }) }
            for (const key of Reflect.ownKeys(captured)) if (!Object.hasOwn(adapted, key)) delete captured[key]
            Object.defineProperties(captured, Object.getOwnPropertyDescriptors(adapted))
          }
          return Reflect.apply(value, target, [captured])
        }
        if (step !== undefined && settling.has(step)) return settling.get(step)
        const run = async () => {
          try {
            signal?.throwIfAborted()
            for (const owner of current) await owner.ensureFresh(agent)
            const opaqueAliases = step?.catalogComplete === false ? delegateNamesFor(agent) : undefined
            if (opaqueAliases?.size > 0) step.blocksTool = name => opaqueAliases.has(name)
            const captured = { ...context, ...(step === undefined ? {} : { toolSet: wrapped, modelSelection: step.modelSelection }) }
            const checkAbort = () => { signal?.throwIfAborted(); captured.signal?.throwIfAborted() }
            let presentationWork
            const settlePresentation = presentation => presentationWork ??= (async () => {
              for (const owner of current) {
                checkAbort()
                if (!active || step?.status === 'closed') throw unavailable()
                presentation = await owner.settlePresentation(presentation, captured)
              }
              checkAbort()
              if (opaqueAliases?.size > 0) {
                presentation = { ...presentation, sections: presentation.sections.map(section => {
                  if (section.name !== SDK_SECTION_NAME || typeof section.text !== 'string') return section
                  const text = stripSdkDeclarations(section.text, opaqueAliases)
                  return text === section.text ? section : { ...section, text }
                }) }
              }
              return normalizeMessageShapeAssembly(presentation, captured, step)
            })()
            beginToolCatalog(captured)
            const invoke = async index => {
              if (index !== current.length) return current[index].assemble(captured, () => invoke(index + 1))
              for (const owner of current) await owner.prepareToolSurface?.(captured)
              if (step) {
                step.projected = applyToolDescriptions(wrapped.view(agent), step.toolDescriptions)
                step.allowed ??= new Set(step.projected.keys())
              }
              await settleSkillDescriptions(ctx, captured)
              checkAbort()
              if (!active || step?.status === 'closed') throw unavailable()
              const forwarding = { agent, step, signal, context: captured, method: value, settlePresentation }
              try { return await assemblyCalls.run(forwarding, () =>
                withProgramStep(step, () => withDelegationDepthContext(captured, step, () => Reflect.apply(value, target, [captured])))) }
              finally { forwarding.context = undefined }
            }
            let final = await invoke(0)
            if (presentationWork === undefined) final = await settlePresentation(final)
            else await presentationWork
            final = settleToolWire(final, captured)
            if (step && !context.toolStep.declarations.some(tool => tool.name === 'run_code')) {
              final = { ...final, tools: final.tools.filter(tool => step.projected.has(tool.name)).map(tool => {
                const definition = step.projected.get(tool.name)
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
  return { owners, dispose() { active = false; off(); offExecute(); offPresentation(); releaseUltra(); releaseSkillDescriptions(); releaseRegistryRoots() } }
}
