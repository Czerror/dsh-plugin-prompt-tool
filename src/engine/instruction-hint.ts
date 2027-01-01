import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { PromptConfig, PromptFrame } from './compile/prompt-config.ts'
import { createEpochPromotion } from './compaction-epoch.ts'
import {
  ancestorDirs,
  collectInstructionFiles,
  ENGINE_PROJECT_ROOT_MARKERS,
  PROJECT_INSTRUCTION_CANDIDATES,
  USER_GLOBAL_INSTRUCTION_FILE,
} from './instruction-files.ts'
import { interpolateStatic } from './interpolate.ts'
import { machinePaths } from './machine-paths.ts'
import { localWorkingDirectory, workingDirectory } from './working-directory.ts'
import { resolveRealWithin } from './path-safety.ts'
import { booleanOption, createWarnOnce, getService, parsePromoteOn, validateConfig } from './shared.ts'
import { PRE_STEP_COORDINATOR_SERVICE } from './service-names.ts'
import { instructionBlocks } from './instruction-blocks.ts'
import { notice, type RuleNotice } from './delivery.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'instruction-hint': { kind: 'instruction-hint'; form: 'notice'; summary: string }
  }
}

type PreStep = Parameters<Events['agent/pre-step']>[0]
interface Coordinator {
  filterInstructions(agent: Agent, messages: UserMessage[], payload: PreStep): UserMessage[]
  withPreStep<T>(payload: PreStep, run: () => Promise<T>): Promise<T>
}

type InstructionFiles = Awaited<ReturnType<typeof collectInstructionFiles>>
type Templates = Record<string, unknown>

export const name = 'instruction-hint'

export const inject: string[] = []

const templateOf = (templates: Templates | undefined, key: string) => typeof templates?.[key] === 'string' ? templates[key] : ''

export function buildInstructionHintText({ root, projectFiles, userGlobalFiles, userGlobalHome }: InstructionFiles, scope: string, templates: Templates | undefined, cwd: string) {
  const sections = []
  if (scope !== 'global' && projectFiles.length > 0) {
    const text = interpolateStatic(templateOf(templates, 'projectTemplate'), { FILES: projectFiles.join(', '), ROOT: root }, cwd, 'projectTemplate')
    if (text.trim().length > 0) sections.push(text)
  }
  if (scope !== 'project' && userGlobalFiles.length > 0) {
    const paths = typeof userGlobalHome === 'string' && userGlobalHome.length > 0
      ? userGlobalFiles.map((name) => join(userGlobalHome, name))
      : userGlobalFiles
    const text = interpolateStatic(templateOf(templates, 'globalTemplate'), { FILES: paths.join(', '), ROOT: root }, cwd, 'globalTemplate')
    if (text.trim().length > 0) sections.push(text)
  }
  if (sections.length === 0) return ''
  const suffix = templateOf(templates, 'suffixTemplate')
  if (suffix.trim().length > 0) sections.push(suffix)
  return sections.join(' ')
}

const HINT_SCOPES = new Set(['all', 'global', 'project'])

function hintScope(value: unknown) {
  return typeof value === 'string' && HINT_SCOPES.has(value) ? value : 'all'
}

const INSTRUCTION_FILE_NAMES = new Set([...PROJECT_INSTRUCTION_CANDIDATES, USER_GLOBAL_INSTRUCTION_FILE])

function instructionRoots(cwd: string) {
  const dirs = ancestorDirs(cwd)
  for (const [index, dir] of dirs.entries()) {
    if (ENGINE_PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(dir, marker)))) return dirs.slice(0, index + 1)
  }
  return [cwd]
}

function readBoundInstructionFile(file: string, cwd: string) {
  if (!INSTRUCTION_FILE_NAMES.has(basename(file))) {
    throw new Error(`instruction-hint: params.file must be an instruction file name (${[...INSTRUCTION_FILE_NAMES].join(', ')}), got ${JSON.stringify(file)}`)
  }
  let real
  try {
    real = resolveRealWithin(resolve(cwd, file), [...instructionRoots(cwd), machinePaths().DSH_HOME], 'instruction file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return ''
    throw error
  }
  try {
    return readFileSync(real, 'utf8').trim()
  } catch {
    return ''
  }
}

export function createInstructionHintResolver(config: Partial<Pick<PromptConfig, 'params' | 'texts'>> = {}) {
  const customText = typeof config?.params?.text === 'string' ? config.params.text.trim()
    : Array.isArray(config.texts) ? config.texts.join('\n\n').trim() : ''
  const scope = hintScope(config?.params?.scope)
  const file = typeof config?.params?.file === 'string' && config.params.file.trim().length > 0
    ? config.params.file.trim()
    : ''
  const fileLabel = typeof config?.params?.displayPath === 'string' && config.params.displayPath.trim().length > 0
    ? config.params.displayPath.trim()
    : file

  return async ({ ctx, agent, session }: Pick<PromptFrame, 'ctx' | 'session'> & { agent?: Agent & { signal?: AbortSignal } }) => {
    if (customText.length > 0) {
      return { text: customText, source: { kind: 'instruction-hint' } }
    }
    const cwd = localWorkingDirectory(ctx, session)
    if (cwd === undefined) return null
    if (file.length > 0) {
      const content = readBoundInstructionFile(file, cwd)
      return content.length > 0
        ? { text: `Instructions from: ${fileLabel}\n\n${content}`, source: { kind: 'instruction-file' } }
        : null
    }
    if (templateOf(config.params, 'projectTemplate').trim().length === 0 && templateOf(config.params, 'globalTemplate').trim().length === 0) return null
    const fs = ctx.get('fs')
    if (fs === undefined) return null
    const found = await collectInstructionFiles(fs, cwd, agent?.signal)
    const text = buildInstructionHintText(found, scope, config.params, cwd)
    return text.length > 0
      ? { text, source: { kind: 'instruction-hint' } }
      : null
  }
}

export function extractInstructionPaths(message: UserMessage) {
  const paths: string[] = []
  const blocks: UserMessage['content'] = Array.isArray(message?.content) ? message.content : []
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    for (const parsed of instructionBlocks(block.text)) {
      if (parsed.action === 'remove') continue
      const path = parsed.path.trim()
      if (path !== '' && !paths.includes(path)) paths.push(path)
    }
  }
  return paths
}

export function buildInstructionHint(original: UserMessage, paths: readonly string[], templates: Templates, cwd: string | undefined, ruleNotice?: RuleNotice): UserMessage {
  const template = templateOf(templates, 'messageTemplate')
  if (template.trim().length === 0) return original
  const text = interpolateStatic(template, { FILES: paths.join(', '), SUFFIX: templateOf(templates, 'suffixTemplate') }, cwd, 'messageTemplate')
  if (text.trim().length === 0) return original
  return {
    id: typeof original?.id === 'string' && original.id !== '' ? original.id : `instruction-hint-${randomUUID()}` as UserMessage['id'],
    role: 'user',
    content: [{
      type: 'text',
      text,
    }],
    source: { kind: 'instruction-hint', ...ruleNotice?.source, ...notice(ruleNotice?.summary || '指令提示') },
  }
}

export function instructionHintMessages(messages: UserMessage[], state: { instructionHinted: boolean; cwd: string | undefined }, templates: Templates, ruleNotice?: RuleNotice) {
  if (templateOf(templates, 'messageTemplate').trim().length === 0) return messages
  const kept = []
  for (const message of messages) {
    const kind: string = message?.source?.kind
    if (kind !== 'agent-instructions') {
      kept.push(message)
      continue
    }
    const paths = extractInstructionPaths(message)
    if (paths.length === 0) {
      kept.push(message)
      continue
    }
    const hint = buildInstructionHint(message, paths, templates, state.cwd, ruleNotice)
    if (hint === message) { kept.push(message); continue }
    if (state.instructionHinted) continue
    state.instructionHinted = true
    kept.push(hint)
  }
  return kept
}


const ALLOWED_KEYS = new Set(['enabled', 'promoteOn', 'includeSubagents', 'projectTemplate', 'globalTemplate', 'suffixTemplate', 'messageTemplate'])

function hasVisibleInstructionHint(session: Agent['session']) {
  const messages = session?.deriveMessages?.()
  return Array.isArray(messages) && messages.some((message) => message?.source?.kind === 'instruction-hint')
}

export function apply(ctx: Context, config: unknown, { report }: { report?(state: 'disabled', reason?: string): void } = {}) {
  const source = validateConfig(name, config, ALLOWED_KEYS)
  const promoteEvents = parsePromoteOn(name, source.promoteOn)
  const includeSubagents = booleanOption(name, source.includeSubagents, 'includeSubagents', false)
  const enabled = booleanOption(name, source.enabled, 'enabled', false)
  if (!enabled) return void report?.('disabled')
  if (!templateOf(source, 'messageTemplate').trim()) return void report?.('disabled', '指令提示模板 messageTemplate 为空')

  const promotion = createEpochPromotion(promoteEvents, { includeSubagents })
  const warnOnce = createWarnOnce(ctx, name)
  ctx.on('session/event', (session, event) => promotion.observe(session, event))

  ctx.on('agent/pre-step', (payload, next) => {
    const { agent } = payload
    const coordinator = getService<Coordinator>(ctx, PRE_STEP_COORDINATOR_SERVICE)
    const run = async () => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      try {
        if (!promotion.status(agent).promoted) return decision
        if (!Array.isArray(decision.messages)) return decision
        if (agent?.session === undefined) return decision
        const messages = typeof coordinator?.filterInstructions === 'function'
          ? coordinator.filterInstructions(agent, decision.messages, payload)
          : decision.messages
        const hintState = { instructionHinted: hasVisibleInstructionHint(agent.session), cwd: workingDirectory(ctx, agent.session).cwd }
        return { ...decision, messages: instructionHintMessages(messages, hintState, source) }
      } catch (error) {
        warnOnce(`${name}: instruction hint conversion failed, keeping messages: ${String((error as Error)?.message || error)}`)
        return decision
      }
    }
    return typeof coordinator?.withPreStep === 'function' ? coordinator.withPreStep(payload, run) : run()
  }, { prepend: true })
}
