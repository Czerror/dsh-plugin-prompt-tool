import { getService, parseToolNames } from './shared.ts'
import { toolScopeSnapshot, toolCatalogNames } from './tool-scope.ts'
import { readSkillCatalog } from './tool-metadata.ts'
import { machinePaths, SAFE_ENV_KEYS } from './machine-paths.ts'
import { currentWorkingDirectory } from './working-directory.ts'
import { createInstructionHintResolver } from './instruction-hint.ts'
import { DISCOVERY_SERVICE, MEMORY_CONTEXT_SERVICE } from './service-names.ts'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type SkillsService from '@deepseek-ai/dsh-skill'
import type ToolsService from '@deepseek-ai/dsh-tools'
import type { MemoryContextOptions, PromptConfig, PromptResolver, ResolvedPrompt } from './compile/prompt-config.ts'

interface MemoryService {
  render(moduleId: string, agent?: Agent, signal?: AbortSignal, body?: string, options?: MemoryContextOptions): string | Promise<string>
  renderChanges(moduleId: string, agent?: Agent, signal?: AbortSignal, body?: string, options?: MemoryContextOptions): Promise<ResolvedPrompt | null>
}
interface CatalogSkill { name?: string; id?: string; locator?: string; description?: string; provider: string; whenToUse?: string }
interface DiscoveryService { get(agent: Agent | undefined, kind: string): { tool: string } | undefined }

const name = 'prompt-config-engine'

function explicitTemplate(config: PromptConfig) {
  const texts = Array.isArray(config.texts) ? config.texts : typeof config.text === 'string' ? [config.text] : []
  return texts.length > 0 ? texts.join('\n\n') : typeof config.params?.text === 'string' ? config.params.text : ''
}

function visibleToolNames(ctx: Context, agent?: Agent) {
  try {
    const tools = getService<ToolsService>(ctx, 'tools')
    if (tools === undefined || typeof tools.getAll !== 'function') return undefined
    const catalog = toolScopeSnapshot(tools, agent)
    if (catalog.complete === false) return new Set<string>()
    return new Set(catalog.visible.map((schema) => schema?.name))
  } catch {
    return undefined
  }
}
function createToolCatalogResolver(config: PromptConfig): PromptResolver {
  if (config.params?.templateEvaluation === true) throw new TypeError('tool-catalog is read-only and does not support templateEvaluation')
  if (typeof config.params?.action !== 'string' || config.params.action.trim().length === 0) {
    throw new TypeError('tool-catalog requires params.action referencing a tool-visibility action')
  }
  const text = explicitTemplate(config)
  return (context) => {
    const { ctx, agent } = context
    if (text.trim().length === 0) return null
    const source = config.toolCatalogSource
    if (source === undefined) throw new TypeError('tool-catalog requires a same-rule tool-visibility action')
    const deny = new Set(source.deny ?? [])
    const declared = [...new Set(source.allow)].filter(tool => !deny.has(tool))
    const adapter = source.discovery === undefined ? undefined
      : getService<DiscoveryService>(ctx, DISCOVERY_SERVICE)?.get?.(agent, source.discovery.kind)
    if (source.discovery !== undefined && typeof adapter?.tool !== 'string') {
      throw new Error(`tool-catalog discovery adapter ${source.discovery.kind} is unavailable`)
    }
    let resident = declared
    const final = toolCatalogNames(context)
    if (final === null) return null
    const visible = final ?? visibleToolNames(ctx, agent)
    if (visible !== undefined) {
      const present = declared.filter((name) => visible.has(name))
      if (present.length === 0) return null
      resident = present
    }
    return { text, variables: { RESIDENT_TOOLS: resident.join(', '), DISCOVERY_TOOL: adapter?.tool ?? '' } }
  }
}

function createEnvFactsResolver(config: PromptConfig): PromptResolver {
  const template = explicitTemplate(config)
  const keys = parseToolNames(typeof config.params?.envKeys === 'string' ? config.params.envKeys : '')
  const rejected = keys.filter((key) => !SAFE_ENV_KEYS.has(key))
  if (rejected.length > 0) {
    throw new TypeError(`${name}: env-facts envKeys not in SAFE_ENV_KEYS: ${rejected.join(', ')} — safe keys: ${[...SAFE_ENV_KEYS].join(', ')}`)
  }
  if (template.trim().length === 0) return () => null
  return ({ ctx, session }) => {
    const paths = machinePaths(currentWorkingDirectory(ctx, session))
    const facts: Record<string, string> = {}
    for (const key of keys) {
      let value
      if (key === 'CWD') value = paths.CWD
      else if (key === 'WORKSPACE' || key === 'DSH_WORKSPACE') value = paths.WORKSPACE
      else if (key === 'DSH_HOME') value = paths.DSH_HOME
      else if (key === 'DSH_SESSION_ID') value = session?.id
      else value = process.env[key]
      if (typeof value === 'string' && value.length > 0) facts[key] = value
    }
    facts.WORKSPACE = paths.WORKSPACE
    facts.CWD = paths.CWD
    const envFacts = Object.entries(facts).map(([key, value]) => `- ${key}=${value}`).join('\n')
    return { text: template, variables: { ...facts, ENV_FACTS: envFacts } }
  }
}

function createSkillCatalogResolver(config: PromptConfig): PromptResolver {
  const template = explicitTemplate(config)
  if (template.trim().length === 0) return () => null
  const rawLimit = config.params?.limit
  const limit = rawLimit == null || rawLimit === '' ? undefined : rawLimit
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0)) throw new TypeError(`${name}: skill-catalog limit must be a non-negative integer`)
  const fields = parseToolNames(typeof config.params?.fields === 'string' ? config.params.fields : '')
    .filter((field) => ['name', 'description', 'whenToUse'].includes(field))
  const whenToUseLabel = typeof config.params?.whenToUseLabel === 'string' ? config.params.whenToUseLabel : ''
  const unnamedLabel = typeof config.params?.unnamedLabel === 'string' ? config.params.unnamedLabel : ''
  const providers = parseToolNames(config.params?.providers)
  const emptyBehavior = config.params?.emptyBehavior === 'text' ? 'text' : 'skip'
  const emptyText = typeof config.params?.emptyText === 'string' ? config.params.emptyText : ''
  let warned = false
  const warnOnceLocal = (ctx: Context, message: string) => {
    if (warned) return
    warned = true
    try {
      ctx?.logger?.warn(message)
    } catch {
    }
  }

  return async (context) => {
    const { ctx, agent, session } = context
    try {
      const skills = getService<SkillsService>(ctx, 'skills')
      if (skills === undefined || typeof skills.list !== 'function') {
        warnOnceLocal(ctx, `${name}: skills service unavailable — skill-catalog config ${config.id} skipped`)
        return null
      }
      const signal = (agent as (Agent & { signal?: AbortSignal }) | undefined)?.signal
      const visible: readonly CatalogSkill[] = await readSkillCatalog(skills, {
        scope: agent ?? ctx,
        cwd: currentWorkingDirectory(ctx, session),
        ...(signal !== undefined ? { signal } : {}),
      }, context)
      const scoped = providers.length === 0
        ? visible
        : visible.filter((skill) => providers.includes(skill?.provider))
      const total = scoped.length
      if (total === 0) {
        if (emptyBehavior !== 'text' || emptyText.length === 0) return null
        return { text: emptyText, variables: { SKILL_COUNT: '0', SKILL_NAMES: '', SKILLS_TEXT: '' } }
      }

      const nameOf = (skill: CatalogSkill) => {
        const value = skill?.name
        if (typeof value === 'string' && value.length > 0) return value
        if (typeof skill?.locator === 'string' && skill.locator.length > 0) return skill.locator
        return String(skill?.id ?? unnamedLabel)
      }
      const firstLine = (value: unknown) => typeof value === 'string' ? value.split('\n')[0]!.trim() : ''
      const rows = (limit === undefined || limit === 0 ? scoped : scoped.slice(0, limit)).map((skill) => {
        const parts = []
        if (fields.includes('name')) parts.push(nameOf(skill))
        if (fields.includes('description')) {
          const description = firstLine(skill?.description)
          if (description.length > 0) parts.push(description)
        }
        if (fields.includes('whenToUse')) {
          const whenToUse = firstLine(skill?.whenToUse)
          if (whenToUse.length > 0) parts.push(`${whenToUseLabel}${whenToUse}`)
        }
        return parts.length === 0 ? '' : `- ${parts.join(': ')}`
      }).filter((line) => line.length > 0)
      const skillsText = rows.join('\n')
      const skillsNames = scoped.map((skill) => nameOf(skill)).join(', ')
      return {
        text: template,
        variables: {
          SKILL_COUNT: String(total),
          SKILL_NAMES: skillsNames,
          SKILLS_TEXT: skillsText,
        },
      }
    } catch (error) {
      warnOnceLocal(ctx, `${name}: skill-catalog config ${config.id} failed, skipping: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}

function createMemoryContextResolver(config: PromptConfig): PromptResolver {
  const body = config.texts.join('\n\n')
  const options = {
    includeLearning: config.params?.includeLearning,
    ruleId: config.ruleId, actionId: config.deliveryActionId,
  }
  return ({ ctx, agent, signal }) => {
    const service = getService<MemoryService>(ctx, MEMORY_CONTEXT_SERVICE)
    if (config.fill === 'memory-context-changes') {
      if (typeof service?.renderChanges !== 'function') throw new Error('memory context dependency missing')
      return service.renderChanges(config.moduleId!, agent, signal, body, options)
    }
    if (typeof service?.render !== 'function') throw new Error('memory context dependency missing')
    const text = service.render(config.moduleId!, agent, signal, body, options)
    return typeof text === 'string' ? { text } : text.then(value => ({ text: value }))
  }
}

export const FILLERS: Record<string, (config: PromptConfig) => PromptResolver> = {
  'memory-context-changes': createMemoryContextResolver,
  'instruction-hint': (config) => {
    const resolve = createInstructionHintResolver(config)
    return ({ ctx, agent, session }) => resolve({ ctx, agent, session })
  },
  'env-facts': (config) => createEnvFactsResolver(config),
  'skill-catalog': (config) => createSkillCatalogResolver(config),
  'tool-catalog': (config) => createToolCatalogResolver(config),
  'memory-context': createMemoryContextResolver,
}

export function createPlaceholderResolver(config: PromptConfig): PromptResolver {
  const make = config.fill === undefined ? undefined : FILLERS[config.fill]
  if (make === undefined) {
    throw new TypeError(`${name}: unknown config fill ${JSON.stringify(config.fill)}`)
  }
  return make(config)
}

export { createInstructionHintResolver }
