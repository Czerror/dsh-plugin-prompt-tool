/**
 * tool-visibility —— 工具可见面：一份声明拥有「模型看得见什么、调得动什么」。
 *
 * SDK 与执行准入在宿主捕获正文前结算；独立的工具 schema 复用同一份策略：
 *  1. 装配目录（tools 数组）——本轮的呈现面；
 *  2. tools:sdk 段正文——模型读到的工具声明；
 *  3. 执行面：步骤集合封存名单，guard 读取同一准入；无集合调用保守判定。
 *
 * 旧实现把同一个意图拆成三条声明（assembly / sdk-strip / guard），其中 guard 属固定
 * 注册效果、不能带规则级 if，于是「有条件下架」被迫再复制一份名单。这里把名单收在
 * 一个动作里：条件由规则引擎在装配通道逐轮求值，执行闸按当前条件**重挂或撤销**，
 * 因此不再有跨轮粘性。
 *
 * 名单语义对齐官方 ToolRestriction（deepseek-harness packages/core/tools/src/index.ts:701-706）：
 * allow 与 deny 可以同时给，判据是「先按 allow 保留，再按 deny 剔除」。requireMatch 只在
 * allow 模式有意义，判据是「这份名单与装配面整体错位」：名单里的名字**一个都不在**目录与
 * 原集合里，才放宽 allow（fail-open）并告警，deny 始终保留。只缺一部分是提供方被
 * 替换或关闭的正常部署差异，收窄照常生效、缺项只留一条诊断；解锁名是只做加法的提示，
 * 不参与这个判定。
 *
 * 原集合的官方 scope/when 与替换、移除始终是上限；不注册额外 restriction，
 * 发现目录因此仍读取原候选，插件收窄不能变成注册目录权限。
 */

import { scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import { Context } from '@deepseek-ai/cordis'
import { RUN_CODE, createMask, labelOf, toolSurfacePlan } from './shared.mjs'
import { createAgentCapability } from '../agent-capability.mjs'
import { SDK_SECTION_NAME, stripSdkDeclarations, sdkToolNames } from '../sdk-strip.mjs'
import { TOOL_INVOCATION_EVENT_TYPES, historyEvents } from '../history.mjs'
import { deferToolWire, hasToolStep, installStandaloneToolWire, programRootFor, toolScopeSnapshot, toolStepFor } from '../tool-scope.mjs'
import { DISCOVERY_SERVICE } from '../service-names.mjs'
import { UNLOCKABLE_DISCOVERY_KINDS } from '../discovery.mjs'
import { mcpToolOwner } from '../mcp-tool-owners.mjs'

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function parseDiscovery(action, label, plugin) {
  const discovery = action.discovery
  if (discovery === undefined) return undefined
  if (!record(discovery)) throw new TypeError(`${plugin}: ${label}.discovery must be an object — { kind, tool?, key? }`)
  const kind = discovery.kind
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new TypeError(`${plugin}: ${label}.discovery.kind is required`)
  }
  // 只有支持「按名解锁」的数据源才能被可见面消费：技能面没有解锁名单语义。
  if (!UNLOCKABLE_DISCOVERY_KINDS.has(kind)) {
    throw new TypeError(`${plugin}: ${label}.discovery.kind ${JSON.stringify(kind)} has no unlock semantics — 可用：${[...UNLOCKABLE_DISCOVERY_KINDS].join(', ')}`)
  }
  const result = { kind }
  for (const field of ['tool', 'key']) {
    if (discovery[field] === undefined) continue
    if (typeof discovery[field] !== 'string' || discovery[field].length === 0) {
      throw new TypeError(`${plugin}: ${label}.discovery.${field} must be a non-empty string`)
    }
    // 工具身份归 adapter 元数据；声明里写这两个键只作断言（不匹配时告警，不改变实际行为）。
    result[field] = discovery[field]
  }
  return result
}


/** 同一份 mask 的稳定身份：名单变化必须重挂执行闸，不能沿用旧名单。 */
function maskKey(mask) {
  const list = (set) => set === undefined ? '' : [...set].sort().join(',')
  return `allow:${list(mask.allow)}|deny:${list(mask.deny)}|require:${mask.requireMatch ? 1 : 0}`
}

/**
 * 从完整历史回收解锁名（判据与旧 assembly.allowFrom 逐条对齐）：认顶层 `tool/call`
 * 与 PTC 嵌套 `tool/ptc-dispatch` 里精确等于发现工具的调用，参数解析失败逐条跳过；
 * 解锁只做加法，不能越过 deny。读完整历史而非可见面：压缩遮蔽那条调用后仍要保留。
 */
function fillUnlocked(into, session, offset, tool, key, warnOnce, plugin, label, candidates, limit = Infinity) {
  // 发现工具是解锁通道本身：它必须恒在放行集里，否则白名单会把它一起裁掉、从此无法解锁。
  into.add(tool)
  let events
  try {
    events = offset === 0 ? historyEvents(session) : session.snapshotEvents(offset)
  } catch (error) {
    warnOnce(`${plugin}: tool-visibility action ${label}: reading session events for discovery failed: ${String(error?.message ?? error)}`)
    return 'unavailable'
  }
  for (const event of events) {
    // PTC 下 run_code 里的嵌套调用落为 tool/ptc-dispatch，不是顶层 tool/call。
    if (!TOOL_INVOCATION_EVENT_TYPES.includes(event?.type) || event?.data?.name !== tool) continue
    const raw = event.data.arguments
    let parsed
    try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { continue }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const value = parsed[key]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      if (typeof item !== 'string' || item.length === 0 || item.startsWith('mcp__') || candidates && !candidates.has(item)) continue
      into.add(item)
      if (into.size > limit || !candidates && item.length > MAX_CACHED_NAME_LENGTH) return 'overflow'
    }
  }
  return 'ok'
}

const MAX_RECOVERED_NAMES = 1024
const MAX_CACHED_NAME_LENGTH = 128
const cacheable = names => names.size <= MAX_RECOVERED_NAMES && [...names].every(name => name.length <= MAX_CACHED_NAME_LENGTH)
const sameNames = (left, right) => left.size === right.size && [...left].every(name => right.has(name))

function officialMcpServer(definition) {
  if (!definition?.name.endsWith('__load_tools') || definition.guidance?.order !== 'MCP_SERVERS') return undefined
  const server = /^mcp:([A-Za-z0-9_-]{1,32}):tools$/.exec(definition.guidance.section)?.[1]
  return server && definition.name === `mcp__${server}__load_tools` ? server : undefined
}

export function prepareToolVisibility(action, plugin) {
  const label = labelOf(action)
  const discovery = parseDiscovery(action, label, plugin)
  if (discovery !== undefined && action.allow === undefined) {
    throw new TypeError(`${plugin}: ${label}.discovery requires allow — 解锁只对白名单有意义`)
  }
  const mask = createMask(action, label, plugin)
  // requireMatch 只对白名单有意义（与 assembly / sdk-strip 同判据）：黑名单没有「必需名单」。
  if (mask.requireMatch && mask.allow === undefined) {
    throw new TypeError(`${plugin}: ${label}.requireMatch only applies to allow — deny lists have no required names`)
  }

  return (mountCtx, { warnOnce, on, collect, onMiss, standalone }) => {
    const recovered = new WeakMap()
    const prepared = new WeakMap()
    if (standalone) collect(installStandaloneToolWire(mountCtx))
    const canUpdateGuard = agent => agent?.ctx != null && (!standalone || scopeTarget(agent, scopeOf(agent.ctx))[Context.filter](mountCtx))
    /** 无集合调用保守判定；有集合时只读所属步骤的封存准入。 */
    const capability = createAgentCapability((agent) => {
      let tools
      try { tools = agent.ctx.tools } catch { tools = agent.ctx.get('tools') }
      if (tools === undefined) return undefined
      // unlocked：本会话装配时冻结的解锁名快照（await next() 期间别的装配会重填共享集合）。
      const state = { blocks: name => mask.blocks(name) }
      const disposers = []
      try {
        if ((mask.deny !== undefined || mask.allow !== undefined) && typeof tools.guard === 'function') {
          const deny = mask.deny
          disposers.push(tools.guard((exec) => {
            const toolName = exec?.name
            const step = toolStepFor(exec)
            if (hasToolStep(exec?.toolStep ?? exec?.toolSet)) {
              if (step?.status !== 'sealed') return `${label}: tool step is pending or closed`
              return toolName !== RUN_CODE && step.blocksTool?.(toolName) ? `${label}: tool is outside the sealed step` : undefined
            }
            if (toolName === RUN_CODE || typeof toolName !== 'string' || toolName.length === 0) return undefined
            if (deny?.has(toolName)) return `${label}: tool ${JSON.stringify(toolName)} is denied by tool-visibility`
            if (state.blocks(toolName)) {
              const hint = toolName.startsWith('mcp__')
                ? 'use a static allow entry or configure its server for official on-demand loading'
                : discovery === undefined
                ? 'the allow list is the only path; this action has no discovery source'
                : `unlock it with tool_search({"toolNames":[${JSON.stringify(toolName)}]}); the gate allows unlocked tools from the next request on`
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
        // 已收集的 disposer 交给声明表统一撤销。
        warnOnce(`${plugin}: tool-visibility action ${label} failed to mount execution gate: ${String(error?.message ?? error)}`)
      }
      return { disposers, data: state }
    })

    // 重挂判定用**本会话的快照**：共享集合在别的装配里会被重填，不能当身份。
    const syncGate = (agent, unlocked) => {
      const key = `${maskKey(mask)}|unlock:${unlocked === undefined ? '' : [...unlocked].sort().join(',')}`
      capability.sync(agent, key)
    }

    collect(capability.releaseAll)
    // 条件为假时 rule-runtime 不进入 handler：未命中回调负责撤掉上一轮注册的执行闸。
    // 裸预览没有 Agent，不能撤已登记的会话闸。
    onMiss((frame) => {
      const agent = frame?.subject?.agent ?? frame?.args?.[1]?.agent
      if (canUpdateGuard(agent)) capability.release(agent.session)
    })

    const prepare = (context, available, complete, definitions) => {
      const step = toolStepFor(context)
      const agent = context?.agent
      // 解锁名先回收，后续裁剪与执行准入共用同一快照。
      // 工具名与参数键来自发现注册表的 adapter 元数据；声明里的同名字段只作断言。
      let unlocked
      if (discovery !== undefined) {
        const registry = typeof mountCtx.get === 'function' ? mountCtx.get(DISCOVERY_SERVICE) : undefined
        const adapter = typeof registry?.get === 'function' ? registry.get(context?.agent, discovery.kind) : undefined
        const unlock = adapter?.unlock
        if (unlock === undefined) {
          warnOnce(`${plugin}: tool-visibility action ${label}: discovery adapter "${discovery.kind}" is not registered for this agent — unlock recovery skipped`)
        } else {
          if (discovery.tool !== undefined && discovery.tool !== unlock.tool) {
            warnOnce(`${plugin}: tool-visibility action ${label}: discovery.tool ${JSON.stringify(discovery.tool)} does not match the "${discovery.kind}" adapter tool ${JSON.stringify(unlock.tool)}`)
          }
          if (discovery.key !== undefined && discovery.key !== unlock.key) {
            warnOnce(`${plugin}: tool-visibility action ${label}: discovery.key ${JSON.stringify(discovery.key)} does not match the "${discovery.kind}" adapter key ${JSON.stringify(unlock.key)}`)
          }
          const session = context?.session ?? agent?.session
          const end = session?.seq
          const previous = session && recovered.get(session)
          const same = previous?.tool === unlock.tool && previous.key === unlock.key && Number.isSafeInteger(end) && end >= previous.end
          let candidates = same && previous.candidates ? available : undefined
          const reuse = same && (!candidates || sameNames(previous.candidates, candidates))
          let names = reuse ? previous.names : new Set()
          const offset = reuse ? previous.end : 0
          let read = reuse && offset === end ? 'ok'
            : fillUnlocked(names, session, offset, unlock.tool, unlock.key, warnOnce, plugin, label, candidates, MAX_RECOVERED_NAMES)
          if (read === 'overflow') {
            candidates = available
            names = new Set()
            read = fillUnlocked(names, session, 0, unlock.tool, unlock.key, warnOnce, plugin, label, candidates)
          }
          if (session && Number.isSafeInteger(end)) {
            if (read === 'ok' && cacheable(names) && (!candidates || cacheable(candidates))) {
              recovered.set(session, { tool: unlock.tool, key: unlock.key, end, names,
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
        // 闸注册失败必须留痕；呈现面照常结算，绝不把异常抛给装配。
        warnOnce(`${plugin}: tool-visibility action ${label} failed to sync execution gate: ${String(error?.message ?? error)}`)
      }
      const plan = complete ? toolSurfacePlan(mask, available) : { failOpen: false, missing: [] }
      const loaders = new Map(), admittedMcp = new Map()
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
      const blocks = name => mask.deny?.has(name) === true
        || (!plan.failOpen && mask.blocks(name, unlocked) && !loaders.has(name) && !admittedMcp.has(name))
      if (step !== undefined) {
        const previous = step.blocksTool
        step.blocksTool = name => previous?.(name) || blocks(name)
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
    const project = (assembled, context) => {
      const step = toolStepFor(context)
      const sdkSection = assembled.sections?.find(section => section?.name === SDK_SECTION_NAME && typeof section.text === 'string')
      if (step === undefined && !Array.isArray(assembled.tools) && sdkSection === undefined) {
        deferToolWire(context, wire => project(wire, context))
        return assembled
      }
      try {
        let result = assembled
        const sdkNames = sdkSection === undefined ? undefined : new Set(sdkToolNames(sdkSection.text))
        const blocks = prepared.get(context) ?? (step === undefined
          ? preparePreview(context, result, sdkNames)
          : handler.prepareToolSurface(context))
        const projectWire = wire => {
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
        // 呈现面失败只告警：执行闸已在上面同步过，deny 仍然拦得住。
        warnOnce(`${plugin}: tool-visibility action ${label} failed, keeping the assembled surface: ${String(error?.message ?? error)}`)
        return assembled
      }
    }
    const preparePreview = (context, result, sdkNames) => {
      const tools = mountCtx.get?.('tools')
      const catalog = tools && toolScopeSnapshot(tools, context.agent)
      const names = new Set([...(result.tools ?? []).map(tool => tool?.name), ...(sdkNames ?? []), ...(catalog?.visible.map(tool => tool.name) ?? [])])
      return prepare(context, names, catalog?.complete ?? true, catalog?.visible ?? [])
    }
    const handler = async (_assembly, context, next) => {
      if (standalone) handler.prepareToolSurface(context)
      return project(await next(), context)
    }
    handler.prepareToolSurface = (context, candidates) => {
      if (prepared.has(context)) return prepared.get(context)
      const step = toolStepFor(context)
      if (step === undefined) return
      const available = candidates ?? new Set((step.originalToolSet ?? context.toolSet).view(context.agent).keys())
      const definitions = (step.originalToolSet ?? context.toolSet).view(context.agent)
      return prepare(context, available, step.catalogComplete !== false, definitions.values())
    }
    collect(on('system-prompt/assemble', handler))
  }
}
