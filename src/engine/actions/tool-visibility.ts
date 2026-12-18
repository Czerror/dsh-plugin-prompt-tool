import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { PromptAssembly, PromptPresentation, AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { WarnOnce } from '../shared.ts'
import { record } from '../registry/definitions.ts'
import type { Action, BindAction } from './shared.ts'
import { scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import { Context } from '@deepseek-ai/cordis'
import { actionFailure, RUN_CODE, createMask, labelOf, toolSurfacePlan } from './shared.ts'
import { createAgentCapability } from '../agent-capability.ts'
import { SDK_SECTION_NAME, stripSdkDeclarations, sdkToolNames } from '../sdk-strip.ts'
import { TOOL_INVOCATION_EVENT_TYPES, historyEvents } from '../history.ts'
import { currentToolExecution, deferToolWire, hasToolStep, installStandaloneToolWire, programRootFor, toolScopeSnapshot, toolStepFor, type ToolStep } from '../tool-scope.ts'
import { DISCOVERY_SERVICE } from '../service-names.ts'
import { LEGACY_TOOL_SEARCH, UNLOCK_TOOLS, UNLOCKABLE_DISCOVERY_KINDS, discoveryName, unlockName } from '../discovery.ts'
import { mcpToolOwner } from '../mcp-tool-owners.ts'

type Names = ReadonlySet<string>
type Mask = ReturnType<typeof createMask>
type Tools = ReadonlyMap<string, ToolDefinition>
type ToolSet = { view(agent?: Agent): Tools }
type Surface = PromptPresentation & Partial<Pick<PromptAssembly, 'tools'>>
type SurfaceContext = AssembleContext & { toolSet?: ToolSet }
type VisibilityScope = ReturnType<typeof scopeTarget<Agent>> & { [Context.filter](context: Context): boolean }
type Owner = { serverName: string; fiber: object }
interface Gate {
  blocks(name: string): boolean
  loaders?: Map<string, Owner>
  admittedMcp?: Map<string, Owner>
}

function parseDiscovery(action: Action, label: string, plugin: string) {
  const discovery = action.discovery
  if (discovery === undefined) return undefined
  if (!record(discovery)) throw new TypeError(`${plugin}: ${label}.discovery must be an object — { kind, tool?, key? }`)
  const kind = discovery.kind
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new TypeError(`${plugin}: ${label}.discovery.kind is required`)
  }
  if (!UNLOCKABLE_DISCOVERY_KINDS.has(kind)) {
    throw new TypeError(`${plugin}: ${label}.discovery.kind ${JSON.stringify(kind)} has no unlock semantics — 可用：${[...UNLOCKABLE_DISCOVERY_KINDS].join(', ')}`)
  }
  if (discovery.releaseIdle !== undefined && typeof discovery.releaseIdle !== 'boolean') {
    throw new TypeError(`${plugin}: ${label}.discovery.releaseIdle must be a boolean`)
  }
  const result: { kind: string; tool?: string; key?: string; releaseIdle: boolean } = { kind, releaseIdle: discovery.releaseIdle === true }
  for (const field of ['tool', 'key'] as const) {
    if (discovery[field] === undefined) continue
    if (typeof discovery[field] !== 'string' || discovery[field].length === 0) {
      throw new TypeError(`${plugin}: ${label}.discovery.${field} must be a non-empty string`)
    }
    result[field] = discovery[field]
  }
  return result
}

function maskKey(mask: Mask) {
  const list = (set?: Names) => set === undefined ? '' : [...set].sort().join(',')
  return `allow:${list(mask.allow)}|deny:${list(mask.deny)}|require:${mask.requireMatch ? 1 : 0}`
}

interface UnlockState {
  names: Set<string>
  turn?: { id: number; user: boolean; used: Set<string> }
}

function fillUnlocked(state: UnlockState, session: Agent['session'], offset: number, tool: string, key: string, releaseIdle: boolean, warnOnce: WarnOnce, plugin: string, label: string, candidates?: Names, limit = Infinity) {
  const into = state.names
  into.add(tool)
  let events
  try {
    events = offset === 0 ? historyEvents(session) : session.snapshotEvents(offset as typeof session.seq)
  } catch (error) {
    warnOnce(`${plugin}: tool-visibility action ${label}: reading session events for discovery failed: ${actionFailure(error)}`)
    return 'unavailable'
  }
  for (const event of events) {
    const data: unknown = event.data
    if (!record(data)) continue
    if (releaseIdle) {
      if (event.type === 'turn/start' && typeof data.turn === 'number') {
        state.turn = { id: data.turn, user: false, used: new Set() }
      } else if (event.type === 'user/message' && state.turn && data.role === 'user' && record(data.source) && data.source.kind === 'user' && data.source.plugin === undefined) {
        state.turn.user = true
      } else if (event.type === 'turn/end' && state.turn && state.turn.id === data.turn) {
        const { user, used } = state.turn
        state.turn = undefined
        if (user && record(data.reason) && data.reason.kind === 'completed') {
          for (const name of into) if (name !== tool && !used.has(name)) into.delete(name)
        }
      }
    }
    if (!TOOL_INVOCATION_EVENT_TYPES.includes(event.type) || typeof data.name !== 'string') continue
    if (state.turn && into.has(data.name)) state.turn.used.add(data.name)
    if (data.name !== tool && discoveryName(data.name) !== tool) continue
    const raw = data.arguments
    let parsed
    try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { continue }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const value = parsed[key]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      const name = unlockName(item)
      if (!name || name.startsWith('mcp__') || candidates && !candidates.has(name)) continue
      into.add(name)
      if (into.size > limit || !candidates && name.length > MAX_CACHED_NAME_LENGTH) return 'overflow'
    }
  }
  return 'ok'
}

const MAX_RECOVERED_NAMES = 1024
const MAX_CACHED_NAME_LENGTH = 128
const cacheable = (names: Names) => names.size <= MAX_RECOVERED_NAMES && [...names].every(name => name.length <= MAX_CACHED_NAME_LENGTH)
const sameNames = (left: Names, right: Names) => left.size === right.size && [...left].every(name => right.has(name))

function officialMcpServer(definition?: ToolDefinition) {
  if (!definition?.name.endsWith('__load_tools') || definition.guidance?.order !== 'MCP_SERVERS') return undefined
  const server = /^mcp:([A-Za-z0-9_-]{1,32}):tools$/.exec(definition.guidance.section ?? '')?.[1]
  return server && definition.name === `mcp__${server}__load_tools` ? server : undefined
}

function isPrivateProgramBinding(step: ToolStep, exec?: ToolExecution) {
  if (!exec?.parent || !exec.definition || exec.schema?.name !== exec.name) return false
  if (step.candidates.has(exec.name) || exec.name.startsWith('mcp__')) return false
  const parent = currentToolExecution()
  if (!parent || parent.name === RUN_CODE || parent.token !== exec.parent.token) return false
  if (parent.agent !== exec.agent || parent.toolStep !== exec.toolStep || parent.rootCallId !== exec.rootCallId) return false
  return step.projected?.has(parent.name) === true
    && (step.candidates.get(parent.name) === parent.definition || step.projected.get(parent.name) === parent.definition)
}

export function prepareToolVisibility(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  const discovery = parseDiscovery(action, label, plugin)
  if (discovery !== undefined && action.allow === undefined) {
    throw new TypeError(`${plugin}: ${label}.discovery requires allow — 解锁只对白名单有意义`)
  }
  const mask = createMask(action, label, plugin)
  if (mask.allow?.has(LEGACY_TOOL_SEARCH)) mask.allow.add(UNLOCK_TOOLS)
  if (mask.deny?.has(LEGACY_TOOL_SEARCH)) mask.deny.add(UNLOCK_TOOLS)
  if (mask.requireMatch && mask.allow === undefined) {
    throw new TypeError(`${plugin}: ${label}.requireMatch only applies to allow — deny lists have no required names`)
  }

  return (mountCtx, { warnOnce, on, collect, onMiss, standalone }) => {
    const recovered = new WeakMap<object, UnlockState & { tool: string; key: string; end: number; candidates?: Names }>()
    const prepared = new WeakMap<object, Gate["blocks"]>()
    if (standalone) collect(installStandaloneToolWire(mountCtx))
    const canUpdateGuard = (agent?: Agent): agent is Agent => agent?.ctx != null && (!standalone || (scopeTarget(agent, scopeOf(agent.ctx)) as VisibilityScope)[Context.filter](mountCtx))
    const capability = createAgentCapability((agent: Agent) => {
      let tools
      try { tools = agent.ctx.tools } catch { tools = agent.ctx.get('tools') }
      if (tools === undefined) return undefined
      const state: Gate = { blocks: name => mask.blocks(name) }
      const disposers = []
      try {
        if ((mask.deny !== undefined || mask.allow !== undefined) && typeof tools.guard === 'function') {
          const deny = mask.deny
          disposers.push(tools.guard((exec: ToolExecution & {toolSet?: unknown}) => {
            const toolName = exec?.name
            const step = toolStepFor(exec)
            if (hasToolStep(exec?.toolStep ?? exec?.toolSet)) {
              if (step?.status !== 'sealed') return `${label}: tool step is pending or closed`
              return toolName !== RUN_CODE && step.blocksTool?.(toolName, exec) ? `${label}: tool is outside the sealed step` : undefined
            }
            if (toolName === RUN_CODE || typeof toolName !== 'string' || toolName.length === 0) return undefined
            if (deny?.has(toolName)) return `${label}: tool ${JSON.stringify(toolName)} is denied by tool-visibility`
            if (state.blocks(toolName)) {
              const hint = toolName.startsWith('mcp__')
                ? 'use a static allow entry or configure its server for official on-demand loading'
                : discovery === undefined
                ? 'the allow list is the only path; this action has no discovery source'
                : `request it with ${UNLOCK_TOOLS}({"toolNames":[${JSON.stringify(toolName)}]}) and check the next request`
              return `${label}: tool ${JSON.stringify(toolName)} is not allowed by tool-visibility; ${hint}`
            }
            const loaderOwner = state.loaders?.get(toolName)
            if (loaderOwner !== undefined && (officialMcpServer(exec.definition) !== loaderOwner.serverName
              || mcpToolOwner(exec.definition)?.fiber !== loaderOwner.fiber)) return `${label}: official MCP loader is no longer available`
            const owner = state.admittedMcp?.get(toolName)
            if (owner !== undefined) {
              const loader = `mcp__${owner.serverName}__load_tools`
              const definition = (programRootFor(tools, agent)?.source ?? tools).get(loader, agent)
              if (!exec.definition || mcpToolOwner(exec.definition)?.fiber !== owner.fiber
                || mcpToolOwner(definition)?.fiber !== owner.fiber) return `${label}: official MCP owner is no longer available`
            }
            return undefined
          }))
        }
      } catch (error) {
        warnOnce(`${plugin}: tool-visibility action ${label} failed to mount execution gate: ${actionFailure(error)}`)
      }
      return { disposers, data: state }
    })

    const syncGate = (agent: Agent, unlocked?: Names) => {
      const key = `${maskKey(mask)}|unlock:${unlocked === undefined ? '' : [...unlocked].sort().join(',')}`
      capability.sync(agent, key)
    }

    collect(capability.releaseAll)
    onMiss((frame) => {
      const agent = frame?.subject?.agent ?? (frame?.args?.[1] as AssembleContext | undefined)?.agent
      if (canUpdateGuard(agent)) capability.release(agent.session)
    })

    const prepare = (context: SurfaceContext, available: Names, complete: boolean, definitions: Iterable<ToolDefinition>) => {
      const step = toolStepFor(context)
      const agent = context?.agent
      let unlocked: Set<string> | undefined
      if (discovery !== undefined) {
        const registry = typeof mountCtx.get === 'function' ? mountCtx.get(DISCOVERY_SERVICE) : undefined
        const adapter = typeof registry?.get === 'function' ? registry.get(context?.agent, discovery.kind) : undefined
        const unlock = adapter?.unlock
        if (unlock === undefined) {
          warnOnce(`${plugin}: tool-visibility action ${label}: discovery adapter "${discovery.kind}" is not registered for this agent — unlock recovery skipped`)
        } else {
          if (step) step.discoveryTool = unlock.tool
          if (discovery.tool !== undefined && discoveryName(discovery.tool) !== unlock.tool) {
            warnOnce(`${plugin}: tool-visibility action ${label}: discovery.tool ${JSON.stringify(discovery.tool)} does not match the "${discovery.kind}" adapter tool ${JSON.stringify(unlock.tool)}`)
          }
          if (discovery.key !== undefined && discovery.key !== unlock.key) {
            warnOnce(`${plugin}: tool-visibility action ${label}: discovery.key ${JSON.stringify(discovery.key)} does not match the "${discovery.kind}" adapter key ${JSON.stringify(unlock.key)}`)
          }
          const session = context?.session ?? agent?.session
          const end = session?.seq
          const previous = session && recovered.get(session)
          const same = previous !== undefined && previous.tool === unlock.tool && previous.key === unlock.key && end !== undefined && Number.isSafeInteger(end) && end >= previous.end
          let candidates = same && previous.candidates ? available : undefined
          const reuse = same && (!candidates || sameNames(previous.candidates!, candidates))
          let state: UnlockState = reuse ? previous : { names: new Set() }
          const offset = reuse ? previous.end : 0
          let read = reuse && offset === end ? 'ok'
            : fillUnlocked(state, session!, offset, unlock.tool, unlock.key, discovery.releaseIdle, warnOnce, plugin, label, candidates, MAX_RECOVERED_NAMES)
          if (read === 'overflow') {
            candidates = available
            state = { names: new Set() }
            read = fillUnlocked(state, session!, 0, unlock.tool, unlock.key, discovery.releaseIdle, warnOnce, plugin, label, candidates)
          }
          const { names, turn } = state
          if (session && end !== undefined && Number.isSafeInteger(end)) {
            if (read === 'ok' && cacheable(names) && (!candidates || cacheable(candidates))) {
              recovered.set(session, { tool: unlock.tool, key: unlock.key, end, names, turn,
                candidates: candidates && (reuse && previous.candidates ? previous.candidates : new Set(candidates)) })
            } else recovered.delete(session)
          }
          if (read === 'ok') unlocked = new Set(names)
        }
      }
      const updateGuard = canUpdateGuard(agent)
      try {
        if (updateGuard) syncGate(agent, unlocked)
      } catch (error) {
        warnOnce(`${plugin}: tool-visibility action ${label} failed to sync execution gate: ${actionFailure(error)}`)
      }
      const plan = complete ? toolSurfacePlan(mask, available) : { failOpen: false, missing: [] }
      const loaders = new Map<string, Owner>(), admittedMcp = new Map<string, Owner>()
      if (mask.allow !== undefined) {
        const tools = [...definitions]
        const loaderScopes = new Set()
        for (const definition of tools) {
          const server = officialMcpServer(definition)
          if (!server || mask.deny?.has(definition.name)) continue
          const owner = mcpToolOwner(definition)
          if (owner?.serverName !== server) continue
          if (!plan.failOpen && mask.blocks(definition.name, unlocked)) loaders.set(definition.name, owner)
          loaderScopes.add(owner.fiber)
        }
        if (loaderScopes.size > 0) for (const definition of tools) {
          if (!definition.name.startsWith('mcp__') || !mask.blocks(definition.name, unlocked)) continue
          const owner = mcpToolOwner(definition)
          if (owner && loaderScopes.has(owner.fiber)) admittedMcp.set(definition.name, owner)
        }
      }
      const blocks = (name: string) => mask.deny?.has(name) === true
        || (!plan.failOpen && mask.blocks(name, unlocked) && !loaders.has(name) && !admittedMcp.has(name))
      if (step !== undefined) {
        if (step === null) throw new TypeError('ambiguous tool step')
        const previous = step.blocksTool
        const denied = step.deniesRequest
        step.deniesRequest = name => denied?.(name) === true || mask.deny?.has(name) === true
          || (discovery === undefined && blocks(name) && !name.startsWith('mcp__'))
        step.blocksTool = (name, exec) => {
          if (previous?.(name, exec)) return true
          if (!blocks(name)) return false
          return mask.deny?.has(name) || !isPrivateProgramBinding(step, exec)
        }
        step.allowed = new Set([...(step.allowed ?? available)].filter(name => !blocks(name)))
      }
      const state = updateGuard ? capability.get(agent.session) : undefined
      if (state !== undefined) {
        state.data.blocks = blocks
        state.data.loaders = loaders
        state.data.admittedMcp = admittedMcp
      }
      if (!complete && mask.requireMatch) {
        warnOnce(`${plugin}: tool-visibility action ${label}: binding catalog unavailable; retaining allow and deny`)
      } else if (plan.failOpen) {
        warnOnce(`${plugin}: tool-visibility action ${label}: none of the resident tools exist (${plan.missing.join(', ')}) — relaxing allow only; deny remains enforced (fail-open)`, `${plugin}: tool-visibility action ${label}: requireMatch fail-open`)
      } else if (plan.missing.length > 0) {
        warnOnce(`${plugin}: tool-visibility action ${label}: resident tools absent (${plan.missing.join(', ')}) — narrowing continues; register replacement providers in the deployment allow list`, `${plugin}: tool-visibility action ${label}: resident tools absent`)
      }
      prepared.set(context, blocks)
      return blocks
    }
    const project = (assembled: Surface, context: SurfaceContext): Surface => {
      const step = toolStepFor(context)
      const sdkSection = assembled.sections?.find(section => section?.name === SDK_SECTION_NAME && typeof section.text === 'string')
      if (step === undefined && !Array.isArray(assembled.tools) && sdkSection === undefined) {
        deferToolWire(context, wire => project(wire, context) as PromptAssembly)
        return assembled
      }
      try {
        let result = assembled
        const sdkNames = sdkSection === undefined ? undefined : new Set(sdkToolNames(sdkSection.text))
        const blocks = prepared.get(context) ?? (step === undefined
          ? preparePreview(context, result, sdkNames)
          : handler.prepareToolSurface(context)!)
        const projectWire = <T extends Surface>(wire: T): T => {
          if (!Array.isArray(wire.tools)) return wire
          const kept = wire.tools.filter(tool => !blocks(tool?.name))
          return kept.length === wire.tools.length ? wire : { ...wire, tools: kept }
        }
        if (Array.isArray(result.tools)) result = projectWire(result)
        else deferToolWire(context, projectWire)
        if (Array.isArray(result.sections)) {
          let changed = false
          let present = sdkNames
          const sections = result.sections.map((section) => {
            if (section?.name !== SDK_SECTION_NAME || typeof section.text !== 'string') return section
            const presentNames = () => {
              present ??= new Set(sdkToolNames(section.text))
              return present
            }
            const names = new Set([...presentNames()].filter(blocks))
            if (names.size === 0) return section
            const stripped = stripSdkDeclarations(section.text, names)
            if (stripped === section.text) return section
            changed = true
            return { ...section, text: stripped }
          })
          if (changed) result = { ...result, sections }
        }
        return result
      } catch (error) {
        if (step !== undefined) throw error
        warnOnce(`${plugin}: tool-visibility action ${label} failed, keeping the assembled surface: ${actionFailure(error)}`)
        return assembled
      }
    }
    const preparePreview = (context: SurfaceContext, result: Surface, sdkNames?: Names) => {
      const tools = mountCtx.get?.('tools')
      const catalog = tools && toolScopeSnapshot(tools, context.agent)
      const names = new Set([...(result.tools ?? []).map(tool => tool?.name), ...(sdkNames ?? []), ...(catalog?.visible.map(tool => tool.name) ?? [])])
      return prepare(context, names, catalog?.complete ?? true, catalog?.visible ?? [])
    }
    const handler = async (_assembly: Surface, context: SurfaceContext, next: () => Promise<Surface>) => {
      if (standalone) handler.prepareToolSurface(context)
      return project(await next(), context)
    }
    handler.prepareToolSurface = (context: SurfaceContext, candidates?: Names) => {
      if (prepared.has(context)) return prepared.get(context)
      const step = toolStepFor(context)
      if (step === undefined) return
      if (step === null) throw new TypeError('ambiguous tool step')
      const available = candidates ?? new Set((step.originalToolSet ?? context.toolSet!).view(context.agent).keys())
      const definitions = (step.originalToolSet ?? context.toolSet!).view(context.agent)
      return prepare(context, available, step.catalogComplete !== false, definitions.values())
    }
    collect(on('system-prompt/assemble', handler))
  }
}
