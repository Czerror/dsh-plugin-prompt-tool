import { Context, symbols } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PtcRunRequest, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import type { ProgramRegistry, ProgramSource } from './tool-scope.ts'
import { activeProgramStep, associateProgramRoot, currentToolExecution, programRootFor, projectProgramSource, toolStepOf } from './tool-scope.ts'
import { SDK_SECTION_NAME } from './sdk-strip.ts'

type RuntimeHook = { count: number; saved?: PropertyDescriptor; wrapped: PtcRuntime['resolve'] }
interface Installation {
  owners: number
  sources: WeakMap<ToolRegistry, ProgramSource>
  runtimes: Set<{ attach(): void; detach(): void }>
  runtime?: Fiber
  off?: () => void
}
const installations = new WeakMap<Context, Installation>()
const reportedUnavailable = new WeakMap<Agent, ToolDefinition>()
const wrappedRuntimes = new WeakMap<PtcRuntime, RuntimeHook>()
const runtimeTarget = (runtime: PtcRuntime) => (runtime as PtcRuntime & { [key: symbol]: PtcRuntime | undefined })?.[symbols.original] ?? runtime

function narrowProgramRequest(request: PtcRunRequest): PtcRunRequest {
  const step = activeProgramStep()
  const exec = currentToolExecution()
  if (!step?.blocksTool || exec?.name !== 'run_code' || exec.parent !== undefined || exec.definition === undefined
    || exec.toolStep !== step.toolStep || exec.agent !== step.agent || !step.toolStep.declares(exec.definition)) return request

  let changed = false
  const bindings = request.bindings?.map(binding => {
    if (binding.global !== 'tools' || binding.errorClass?.name !== 'ToolCallError'
      || binding.errorClass.memberNameProperty !== 'toolName') return binding
    const entries = Object.entries(binding.functions)
    const allowed = entries.filter(([name]) => step.status === 'sealed' && !step.blocksTool!(name))
    if (allowed.length === entries.length) return binding
    changed = true
    const functions: typeof binding.functions = Object.assign(Object.create(null), Object.fromEntries(allowed))
    return { ...binding, functions }
  })
  return changed ? { ...request, bindings } : request
}

function attachRuntimeResolve(runtime: PtcRuntime, state: Installation) {
  const target = runtimeTarget(runtime)
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return () => {}
  let record = wrappedRuntimes.get(target)
  if (record === undefined) {
    const saved = Object.getOwnPropertyDescriptor(target, 'resolve')
    if (saved === undefined ? !Object.isExtensible(target) : !saved.configurable) return () => {}
    const resolve = target.resolve
    if (typeof resolve !== 'function') return () => {}
    const current: RuntimeHook = record = { count: 0, saved, wrapped(this: PtcRuntime, request: PtcRunRequest) {
      return Reflect.apply(resolve, this, [current.count > 0 && state.owners > 0 ? narrowProgramRequest(request) : request])
    } }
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
    if (record.saved === undefined) delete (target as Partial<PtcRuntime>).resolve
    else Object.defineProperty(target, 'resolve', record.saved)
  }
}

function ensureInstallation(root: Context) {
  let state = installations.get(root)
  if (state === undefined) {
    state = { owners: 0, sources: new WeakMap<ToolRegistry, ProgramSource>(), runtimes: new Set() }
    installations.set(root, state)
  }
  return state
}

export function observeProgramRuntimeInstance(ctx: Context, runtime: PtcRuntime) {
  const target = runtimeTarget(runtime)
  if (!ctx || !target || (typeof target !== 'object' && typeof target !== 'function')) return () => {}
  const state = ensureInstallation(ctx[Context.root])
  let detach: (() => void) | undefined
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

function observeProgramRuntime(root: Context, state: Installation) {
  return root.inject(['ptcRuntime'], ctx => {
    const detach = attachRuntimeResolve(ctx.ptcRuntime, state)
    ctx.effect(() => detach)
  })
}

function isProgramRegistry(registry: ToolRegistry & Partial<ProgramRegistry>): registry is ProgramRegistry {
  return typeof registry.bindings === 'function' && typeof registry.declaredBy === 'function' && registry.get('run_code') !== undefined
}

function interceptRegistryRoots(root: Context, state: Installation) {
  return root.on('internal/get', (_caller, name, _error, next) => {
    const service: Context['tools'] | undefined = next()
    if (name !== 'tools' || service === undefined) return service
    return new Proxy(service, {
      get(target, property, receiver) {
        if (property !== 'setRoot') return Reflect.get(target, property, receiver)
        return (registry: ToolRegistry) => {
          if (state.owners === 0 || !isProgramRegistry(registry)) return target.setRoot(registry)
          const saved = Object.getOwnPropertyDescriptor(registry, 'include')
          const include = registry.include
          if (saved === undefined ? !Object.isExtensible(registry) : !saved.configurable) return target.setRoot(registry)
          const interceptedInclude = function (this: ToolRegistry, source: ProgramSource) {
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
            if (saved === undefined) delete (registry as Partial<ToolRegistry>).include
            else Object.defineProperty(registry, 'include', saved)
          }
        }
      },
    })
  }, { global: true })
}

export function installRegistryRoots(ctx: Context) {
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
      state.off!()
      void state.runtime!.dispose()
      for (const entry of state.runtimes) entry.detach()
    }
  }
}

export function programEntryFor(tools: Pick<ToolRegistry, 'get'> | undefined, agent?: object) {
  if (tools === undefined) return undefined
  try {
    return tools.get('run_code', agent)
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error
    return undefined
  }
}

export function includeNativeProgram(ctx: Context, agent: Agent, Registry: typeof PtcToolRegistry) {
  const registry = new Registry(ctx, { name: 'run_code', host: 'bound' })
  const entry = registry.get('run_code')!
  const source: ProgramSource = {
    get: (name, scope) => scope === agent && name !== entry.name ? ctx.tools.get(name, scope) : undefined,
    getAll: scope => scope === agent ? ctx.tools.getAll(scope).filter(tool => tool !== entry) : [],
  }
  const projected = projectProgramSource(source)
  const dispose = ctx.effect(function* () {
    yield registry.include(projected)
    yield associateProgramRoot(registry, source, entry)
    yield ctx.tools.guard(exec => {
      if (exec.agent !== agent || exec.parent || programEntryFor(ctx.tools, agent) !== entry) return
      if (exec.definition !== entry || toolStepOf(exec.toolStep, agent)?.nativeProgram !== entry) {
        return 'prompt-tool: call tools through the current run_code entry'
      }
    })
    yield ctx.systemPrompt.section({
      name: SDK_SECTION_NAME, order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'), interpolate: false,
      text: ({ toolStep }) => toolStep?.agent === agent && activeProgramStep()?.nativeProgram === entry ? registry.renderSdk(toolStep) : '',
    })
    yield ctx.tools.include({
      get: (name, scope) => scope === agent || scope === undefined ? registry.get(name) : undefined,
      getAll: scope => scope === agent || scope === undefined ? registry.getAll() : [],
    })
  })
  return { entry, dispose }
}

export function mountProgramRoot(ctx: Context, Registry: typeof PtcToolRegistry) {
  try {
    new Registry(ctx, { name: 'run_code', host: 'bound' }).mountRoot()
    return true
  } catch (error) {
    if ((error as { message?: unknown } | null)?.message !== 'Only one root tool registry may be installed in each scope') throw error
    return false
  }
}

export async function ensureProgramRoot(agent: Agent) {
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
