import { Context, symbols } from '@deepseek-ai/cordis'
import { activeProgramStep, associateProgramRoot, currentToolExecution, programRootFor, projectProgramSource } from './tool-scope.mjs'

const installations = new WeakMap()
const reportedUnavailable = new WeakMap()
const wrappedRuntimes = new WeakMap()

function narrowProgramRequest(request) {
  const step = activeProgramStep()
  const exec = currentToolExecution()
  if (!step?.blocksTool || exec?.name !== 'run_code' || exec.parent !== undefined || exec.definition === undefined
    || exec.toolStep !== step.toolStep || exec.agent !== step.agent || !step.toolStep.declares(exec.definition)) return request

  let changed = false
  const bindings = request.bindings?.map(binding => {
    if (binding.global !== 'tools' || binding.errorClass?.name !== 'ToolCallError'
      || binding.errorClass.memberNameProperty !== 'toolName') return binding
    const entries = Object.entries(binding.functions)
    const allowed = entries.filter(([name]) => step.status === 'sealed' && !step.blocksTool(name))
    if (allowed.length === entries.length) return binding
    changed = true
    return { ...binding, functions: Object.assign(Object.create(null), Object.fromEntries(allowed)) }
  })
  return changed ? { ...request, bindings } : request
}

function attachRuntimeResolve(runtime, state) {
  const target = runtime?.[symbols.original] ?? runtime
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return () => {}
  let record = wrappedRuntimes.get(target)
  if (record === undefined) {
    const saved = Object.getOwnPropertyDescriptor(target, 'resolve')
    if (saved === undefined ? !Object.isExtensible(target) : !saved.configurable) return () => {}
    const resolve = target.resolve
    if (typeof resolve !== 'function') return () => {}
    record = { count: 0, saved, wrapped: null }
    record.wrapped = function (request) {
      return Reflect.apply(resolve, this, [record.count > 0 && state.owners > 0 ? narrowProgramRequest(request) : request])
    }
    Object.defineProperty(target, 'resolve', { value: record.wrapped, configurable: true })
    wrappedRuntimes.set(target, record)
  }
  record.count++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--record.count > 0) return
    wrappedRuntimes.delete(target)
    if (target.resolve !== record.wrapped) return
    if (record.saved === undefined) delete target.resolve
    else Object.defineProperty(target, 'resolve', record.saved)
  }
}

function ensureInstallation(root) {
  let state = installations.get(root)
  if (state === undefined) {
    state = { owners: 0, sources: new WeakMap(), runtimes: new Set() }
    installations.set(root, state)
  }
  return state
}

export function observeProgramRuntimeInstance(ctx, runtime) {
  const target = runtime?.[symbols.original] ?? runtime
  if (!ctx || !target || (typeof target !== 'object' && typeof target !== 'function')) return () => {}
  const state = ensureInstallation(ctx[Context.root])
  let detach
  const entry = {
    attach() { detach ??= attachRuntimeResolve(target, state) },
    detach() {
      detach?.()
      detach = undefined
    },
  }
  state.runtimes.add(entry)
  if (state.owners > 0) entry.attach()
  let released = false
  return () => {
    if (released) return
    released = true
    state.runtimes.delete(entry)
    entry.detach()
  }
}

function observeProgramRuntime(root, state) {
  return root.inject(['ptcRuntime'], ctx => {
    const detach = attachRuntimeResolve(ctx.ptcRuntime, state)
    ctx.effect(() => detach)
  })
}

function interceptRegistryRoots(root, state) {
  return root.on('internal/get', (_caller, name, _error, next) => {
    const service = next()
    if (name !== 'tools' || service === undefined) return service
    return new Proxy(service, {
      get(target, property, receiver) {
        if (property !== 'setRoot') return Reflect.get(target, property, receiver)
        return registry => {
          if (state.owners === 0 || typeof registry.bindings !== 'function' || typeof registry.declaredBy !== 'function'
            || registry.get('run_code') === undefined) return target.setRoot(registry)
          const saved = Object.getOwnPropertyDescriptor(registry, 'include')
          const include = registry.include
          if (saved === undefined ? !Object.isExtensible(registry) : !saved.configurable) return target.setRoot(registry)
          const interceptedInclude = function (source) {
            state.sources.set(registry, source)
            const projected = projectProgramSource(source)
            return include.call(this, {
              get: (name, agent) => (state.owners === 0 ? source : projected).get(name, agent),
              getAll: agent => (state.owners === 0 ? source : projected).getAll(agent),
            })
          }
          Object.defineProperty(registry, 'include', { value: interceptedInclude, configurable: true })
          try {
            const off = target.setRoot(registry)
            const source = state.sources.get(registry)
            if (source !== undefined) associateProgramRoot(registry, source)
            return off
          } finally {
            if (saved === undefined) delete registry.include
            else Object.defineProperty(registry, 'include', saved)
          }
        }
      },
    })
  }, { global: true })
}

export function installRegistryRoots(ctx) {
  const root = ctx[Context.root]
  const state = ensureInstallation(root)
  if (state.owners++ === 0) {
    state.runtime = observeProgramRuntime(root, state)
    state.off = interceptRegistryRoots(root, state)
    for (const entry of state.runtimes) entry.attach()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (--state.owners === 0) {
      state.off()
      void state.runtime.dispose()
      for (const entry of state.runtimes) entry.detach()
    }
  }
}

export function programEntryFor(tools, agent) {
  if (tools === undefined) return undefined
  try {
    return tools.get('run_code', agent)
  } catch (error) {
    if (error?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error
    return undefined
  }
}

export function mountProgramRoot(ctx, PtcToolRegistry) {
  try {
    new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound' }).mountRoot()
    return true
  } catch (error) {
    if (error?.message !== 'Only one root tool registry may be installed in each scope') throw error
    return false
  }
}

export async function ensureProgramRoot(agent) {
  const ctx = agent.ctx
  const tools = ctx.get('tools')
  const entry = programEntryFor(tools, agent)
  if (entry === undefined || programRootFor(tools, agent) !== undefined) return true
  if (reportedUnavailable.get(agent) !== entry) {
    reportedUnavailable.set(agent, entry)
    ctx.logger.warn('prompt-tool: 当前 PTC 根的注册来源不可用，保留现有 run_code 并按不完整目录处理')
  }
  return false
}
