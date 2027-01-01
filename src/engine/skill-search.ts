import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import { importHostPackage } from './host-package.ts'
import { keepDisposer, toJsonSchema } from './shared.ts'
import { currentEvents } from './history.ts'
import { type DiscoveryRegistry, queryTokens, renderRows, rankRows, scoreRows } from './discovery.ts'
import { DISCOVERY_SERVICE } from './service-names.ts'
import { currentWorkingDirectory } from './working-directory.ts'

const { isModelInvocable, renderSkillContent } = await importHostPackage('@deepseek-ai/dsh-skill')

export const name = 'skill-search'

export const inject = ['agents', 'tools', 'skills']


export { queryTokens }

export function scoreSkills(skills: readonly SkillSummary[], wanted: readonly string[]) {
  return rankRows(scoreRows(skills, wanted, {
    haystackOf: (skill) => `${skill?.name ?? ''} ${skill?.description ?? ''} ${skill?.whenToUse ?? ''}`,
  })).map((row) => ({ ...row, skill: row.item }))
}

const MAX_RESULTS = 20
const HINT_LENGTH = 120

function skillSummary(skill: SkillSummary, tokens: readonly string[]) {
  const [summary = '', ...details] = skill.description.split(/\r?\n/)
  const shown = `${skill.name} ${summary}`.toLowerCase()
  const missing = tokens.filter(token => !shown.includes(token))
  if (!missing.length) return summary
  for (const [field, value] of [['description', details.join(' ')], ['whenToUse', skill.whenToUse]] as const) {
    if (!value) continue
    const text = value.replace(/\s+/g, ' ').trim()
    const lower = text.toLowerCase()
    for (const token of missing) {
      const at = lower.indexOf(token)
      if (at < 0) continue
      const start = Math.max(0, at - HINT_LENGTH / 3)
      const end = start + HINT_LENGTH
      return `${summary} [${field}: ${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}]`
    }
  }
  return summary
}

export function renderMatches(scored: readonly { skill: SkillSummary; name: string; exact: boolean }[], query: string, complete = true) {
  const tokens = queryTokens(query)
  return renderRows(scored, {
    query,
    limit: MAX_RESULTS,
    noun: 'skills',
    emptyText: complete
      ? `No visible skills matched "${query}". Try a different keyword or load an exact name with skill_load.`
      : `Skill discovery did not complete, so nothing can be concluded about "${query}". Retry skill_search before treating a skill as unavailable.`,
    lineOf: ({ skill, name, exact }) => `- ${name}${exact ? ' (exact name)' : ''}: ${skillSummary(skill, tokens)}`,
    warnings: complete ? [] : ['Skill discovery is incomplete; these results may be partial.'],
    footer: 'Choose by relevance. Reuse visible instructions or call skill_load with the exact name. Follow the instructions once visible.',
  })
}

export function skillLoadedInContext(session: unknown, name: string) {
  return currentEvents(session).some(event => event?.type === 'user/message'
    && event.data?.source?.kind === 'skill-invocation'
    && 'name' in event.data.source && event.data.source.name === name)
}

export function apply(ctx: Context, _config: unknown, options: { agent?: Agent } = {}) {
  const disposeSearch = ctx.tools.register({
    name: 'skill_search',
    description: [
      'Reuse visible instructions. For a known applicable skill, call skill_load directly by exact name.',
      `Find other registered skills by name, description or usage hint. Omit query to list up to ${MAX_RESULTS}. Search knowledge and history separately when needed.`,
      'Continue if none apply. An empty or incomplete search does not prove a skill is unavailable.',
    ].join('\n'),
    parameters: toJsonSchema({
      query: { type: 'string', required: false, description: 'search keywords (e.g. "pdf", "obsidian", "代码审查")' },
    }),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v: { text: string }) => [{ type: 'text', text: v.text }],
    },
    async execute(args: { query?: unknown }, exec) {
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      try {
        const snapshot = await ctx.skills.snapshot({
          scope: exec?.agent ?? ctx,
          cwd: currentWorkingDirectory(ctx, exec?.agent?.session),
          signal: exec?.signal,
        })
        exec?.signal?.throwIfAborted()
        const visible = snapshot.skills.filter(isModelInvocable)
        const scored = query.length === 0
          ? visible.map((skill) => ({ skill, name: skill.name, score: 0, exact: false }))
          : scoreSkills(visible, queryTokens(query))
        return { text: renderMatches(scored, query, snapshot.complete).join('\n') }
      } catch (error) {
        return { text: `skill_search unavailable: ${String((error as { message?: unknown } | null)?.message || error)}` }
      }
    },
  })

  keepDisposer(ctx, disposeSearch, 'skill-search: skill_search')

  const disposeLoad = ctx.tools.register({
    name: 'skill_load',
    description: 'Load one model-invocable skill with a nonempty body by exact name. No prior search is required. Reuse visible instructions. Confirm the body in the next model request before following it.',
    parameters: toJsonSchema({
      name: { type: 'string', required: true, description: 'exact skill name (kebab-case, as registered)' },
    }),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v: { text: string }) => [{ type: 'text', text: v.text }],
    },
    async execute(args: { name?: unknown }, exec) {
      try {
        const agent = exec?.agent
        if (agent === undefined) return { text: 'skill_load requires an agent context.' }
        const name = typeof args?.name === 'string' ? args.name.trim() : ''
        if (name.length === 0) {
          return { text: `Provide an exact skill name. Without a query, skill_search lists up to ${MAX_RESULTS} visible skills.` }
        }
        const options = {
          scope: agent,
          cwd: currentWorkingDirectory(ctx, agent.session),
          signal: exec?.signal,
        }
        const snapshot = await ctx.skills.snapshot(options)
        options.signal?.throwIfAborted()
        const summary = snapshot.skills.find((entry) => entry.name === name)
        if (summary === undefined) {
          return { text: snapshot.complete
            ? `No skill named "${name}" is registered for this session. Check the exact name against what skill_search lists, or ask the user for it.`
            : 'Skill discovery is incomplete, so the name could not be confirmed. Retry skill_load before concluding the skill does not exist.' }
        }
        if (!isModelInvocable(summary)) return { text: `Skill "${name}" is not available for model invocation.` }
        const skill = await ctx.skills.get(name, options)
        options.signal?.throwIfAborted()
        if (skill === undefined) {
          return { text: `Skill "${name}" is no longer available — it was registered but its body could not be loaded. Retry once, then run skill_search to see what is still registered.` }
        }
        if (agent.inbox.nextStep.some(({ source }) => source?.kind === 'skill-invocation' && source.name === name)) {
          return { text: `Skill "${name}" is already queued for the next request.` }
        }
        if (skillLoadedInContext(agent.session, name)) {
          return { text: `Skill "${name}" is already in context. Reuse its instructions. For an explicit reload, ask the user to invoke /${name} again.` }
        }
        if (!isModelInvocable(skill)) return { text: `Skill "${name}" is not available for model invocation.` }
        if (skill.content.trim().length === 0) {
          return { text: `Skill "${name}" has no loadable body.` }
        }
        agent.inject({
          id: `skill-load-${name}-${Date.now()}` as MessageId,
          role: 'user',
          content: [{ type: 'text', text: renderSkillContent(skill) }],
          source: { kind: 'skill-invocation', name, form: 'instructions' },
        })
        return { text: `Skill "${name}" loaded; its instructions will be injected for the next request.` }
      } catch (error) {
        return { text: `skill_load failed: ${String((error as { message?: unknown } | null)?.message || error)}` }
      }
    },
  })
  keepDisposer(ctx, disposeLoad, 'skill-search: skill_load')

  const registry: DiscoveryRegistry | undefined = typeof ctx.get === 'function' ? ctx.get(DISCOVERY_SERVICE) : undefined
  const disposeAdapter = registry === undefined ? undefined : registry.register(options.agent, 'skills', discoveryAdapter)
  return () => {
    if (typeof disposeAdapter === 'function') disposeAdapter()
    if (typeof disposeSearch === 'function') disposeSearch()
    if (typeof disposeLoad === 'function') disposeLoad()
  }
}

export const discoveryAdapter = Object.freeze({
  kind: 'skills',
  tool: 'skill_search',
})
