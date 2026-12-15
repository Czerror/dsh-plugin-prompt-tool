import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import { importHostPackage } from './host-package.ts'
import { keepDisposer, toJsonSchema } from './shared.ts'
import { currentEvents } from './history.ts'
import { type DiscoveryRegistry, queryTokens, renderRows, rankRows, scoreRows } from './discovery.ts'
import { DISCOVERY_SERVICE } from './service-names.ts'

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

export function renderMatches(scored: readonly { skill: SkillSummary; name: string; exact: boolean }[], query: string, complete = true) {
  return renderRows(scored, {
    query,
    limit: MAX_RESULTS,
    noun: 'skills',
    emptyText: complete
      ? `No skills match "${query}" — no skill matched your keywords; skill_load still loads any exact name in the registry, and calling skill_search with no arguments lists every visible skill.`
      : `Skill discovery did not complete, so nothing can be concluded about "${query}". Retry skill_search before treating a skill as unavailable.`,
    lineOf: ({ skill, name, exact }) => `- ${name}${exact ? ' (exact)' : ''}: ${String(skill?.description ?? '').split('\n')[0]}`,
    warnings: complete ? [] : ['Skill discovery is incomplete; these results may be partial.'],
    footer: 'Names and descriptions establish relevance, not loaded instructions. skill_load({"name": "<exact name>"}) makes the body available on the next model request; readiness requires its instructions in the current context.',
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
      'Before starting work, search for skills relevant to the task. Results contain names and short descriptions for judging relevance; applicable skill instructions must be loaded into the current context and followed.',
      '',
      'skill_load loads any exact name in the registry, so a skill the search did not surface still loads by its name.',
      '',
      '`query` searches skill names and descriptions (Chinese keywords work). No arguments lists visible skills, with truncation and the matching total marked.',
      'When no skill applies, continue the task. A conclusion that a skill is unavailable needs a confirming result; an empty keyword match or incomplete discovery is insufficient.',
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
          cwd: exec?.agent?.session?.header?.cwd,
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
    description: 'Load the full instructions of ONE skill by its exact registered name for the next model request. An applicable skill is ready when its body is present in the current context; a search match or load receipt alone is insufficient. Follow the loaded instructions when working. The name may come from skill_search, the skill list, or the user; any exact name in the registry works. Already visible instructions are reused without another injection.',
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
          return { text: 'skill_load needs an exact skill name — call it with one, or run skill_search with no arguments to list every visible skill.' }
        }
        const options = {
          scope: agent,
          cwd: agent.session.header.cwd,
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
        // shortcut: 同批重复 skill_load 尚不可从持久历史看见；需要时按当前步骤去重。
        if (skillLoadedInContext(agent.session, name)) {
          return { text: `Skill "${name}" is already loaded in this context — its instructions are above (or earlier in this session), so nothing was injected again. Follow them without another load; if the user explicitly asks to reload it, let them re-send it as a /${name} gesture.` }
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
