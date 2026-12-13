import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createEpochPromotion } from './compaction-epoch.mjs'
import {
  ancestorDirs,
  collectInstructionFiles,
  ENGINE_PROJECT_ROOT_MARKERS,
  PROJECT_INSTRUCTION_CANDIDATES,
  USER_GLOBAL_INSTRUCTION_FILE,
} from './instruction-files.mjs'
import { interpolateStatic } from './interpolate.mjs'
import { machinePaths } from './machine-paths.mjs'
import { resolveRealWithin } from './path-safety.mjs'
import { booleanOption, createWarnOnce, getService, parsePromoteOn, validateConfig } from './shared.mjs'
import { PRE_STEP_COORDINATOR_SERVICE } from './service-names.mjs'
import { instructionBlocks } from './instruction-blocks.mjs'

export const name = 'instruction-hint'

export const inject = []

const templateOf = (templates, key) => typeof templates?.[key] === 'string' ? templates[key] : ''

export function buildInstructionHintText({ root, projectFiles = [], userGlobalFiles = [], userGlobalHome } = {}, scope = 'all', templates = {}) {
  const sections = []
  if (scope !== 'global' && projectFiles.length > 0) {
    const text = interpolateStatic(templateOf(templates, 'projectTemplate'), { FILES: projectFiles.join(', '), ROOT: root ?? '' }, undefined, 'projectTemplate')
    if (text.trim().length > 0) sections.push(text)
  }
  if (scope !== 'project' && userGlobalFiles.length > 0) {
    const paths = typeof userGlobalHome === 'string' && userGlobalHome.length > 0
      ? userGlobalFiles.map((name) => join(userGlobalHome, name))
      : userGlobalFiles
    const text = interpolateStatic(templateOf(templates, 'globalTemplate'), { FILES: paths.join(', '), ROOT: root ?? '' }, undefined, 'globalTemplate')
    if (text.trim().length > 0) sections.push(text)
  }
  if (sections.length === 0) return ''
  const suffix = templateOf(templates, 'suffixTemplate')
  if (suffix.trim().length > 0) sections.push(suffix)
  return sections.join(' ')
}

const HINT_SCOPES = new Set(['all', 'global', 'project'])

function hintScope(value) {
  return typeof value === 'string' && HINT_SCOPES.has(value) ? value : 'all'
}

const INSTRUCTION_FILE_NAMES = new Set([...PROJECT_INSTRUCTION_CANDIDATES, USER_GLOBAL_INSTRUCTION_FILE])

function instructionRoots(cwd) {
  const dirs = ancestorDirs(cwd)
  for (const [index, dir] of dirs.entries()) {
    if (ENGINE_PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(dir, marker)))) return dirs.slice(0, index + 1)
  }
  return [cwd]
}

function readBoundInstructionFile(file, cwd) {
  if (!INSTRUCTION_FILE_NAMES.has(basename(file))) {
    throw new Error(`instruction-hint: params.file must be an instruction file name (${[...INSTRUCTION_FILE_NAMES].join(', ')}), got ${JSON.stringify(file)}`)
  }
  let real
  try {
    real = resolveRealWithin(resolve(cwd, file), [...instructionRoots(cwd), machinePaths().DSH_HOME], 'instruction file')
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    throw error
  }
  try {
    return readFileSync(real, 'utf8').trim()
  } catch {
    return ''
  }
}

export function createInstructionHintResolver(config = {}) {
  const customText = typeof config?.params?.text === 'string' ? config.params.text.trim()
    : Array.isArray(config.texts) ? config.texts.join('\n\n').trim() : ''
  const scope = hintScope(config?.params?.scope)
  const file = typeof config?.params?.file === 'string' && config.params.file.trim().length > 0
    ? config.params.file.trim()
    : ''
  const fileLabel = typeof config?.params?.displayPath === 'string' && config.params.displayPath.trim().length > 0
    ? config.params.displayPath.trim()
    : file

  return async ({ ctx, agent, session }) => {
    const id = `instruction-hint-${session.id}-${randomUUID()}`
    if (customText.length > 0) {
      return { id, text: customText, source: { kind: 'instruction-hint', form: 'hint' } }
    }
    if (file.length > 0) {
      const content = readBoundInstructionFile(file, session.header?.cwd ?? process.cwd())
      return content.length > 0
        ? { id, text: `Instructions from: ${fileLabel}\n\n${content}`, source: { kind: 'instruction-file', form: 'instructions' } }
        : null
    }
    if (templateOf(config.params, 'projectTemplate').trim().length === 0 && templateOf(config.params, 'globalTemplate').trim().length === 0) return null
    const fs = ctx.get('fs')
    if (fs === undefined) return null
    const cwd = session.header?.cwd ?? process.cwd()
    const found = await collectInstructionFiles(fs, cwd, agent.signal)
    const text = buildInstructionHintText(found, scope, config.params)
    return text.length > 0
      ? { id, text, source: { kind: 'instruction-hint', form: 'hint' } }
      : null
  }
}

export function extractInstructionPaths(message) {
  const paths = []
  const blocks = Array.isArray(message?.content) ? message.content : []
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

export function buildInstructionHint(original, paths, sourceName = 'instruction-hint', templates = {}) {
  const template = templateOf(templates, 'messageTemplate')
  if (template.trim().length === 0) return original
  const text = interpolateStatic(template, { FILES: paths.join(', '), SUFFIX: templateOf(templates, 'suffixTemplate') }, undefined, 'messageTemplate')
  if (text.trim().length === 0) return original
  return {
    id: typeof original?.id === 'string' && original.id !== '' ? original.id : `instruction-hint-${randomUUID()}`,
    role: 'user',
    content: [{
      type: 'text',
      text,
    }],
    source: { kind: 'instruction-hint', form: 'hint', plugin: sourceName },
  }
}

export function instructionHintMessages(messages, state, sourceName = 'instruction-hint', templates = {}) {
  if (templateOf(templates, 'messageTemplate').trim().length === 0) return messages
  const kept = []
  for (const message of messages) {
    if (message?.source?.kind !== 'agent-instructions') {
      kept.push(message)
      continue
    }
    const paths = extractInstructionPaths(message)
    if (paths.length === 0) {
      kept.push(message)
      continue
    }
    const hint = buildInstructionHint(message, paths, sourceName, templates)
    if (hint === message) { kept.push(message); continue }
    if (state.instructionHinted) continue
    state.instructionHinted = true
    kept.push(hint)
  }
  return kept
}


const ALLOWED_KEYS = new Set(['enabled', 'promoteOn', 'includeSubagents', 'projectTemplate', 'globalTemplate', 'suffixTemplate', 'messageTemplate'])

function hasVisibleInstructionHint(session) {
  const messages = session?.deriveMessages?.()
  return Array.isArray(messages) && messages.some((message) => message?.source?.kind === 'instruction-hint')
}

export function apply(ctx, config, { report } = {}) {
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
    const coordinator = getService(ctx, PRE_STEP_COORDINATOR_SERVICE)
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
        const hintState = { instructionHinted: hasVisibleInstructionHint(agent.session) }
        return { ...decision, messages: instructionHintMessages(messages, hintState, name, source) }
      } catch (error) {
        warnOnce(`${name}: instruction hint conversion failed, keeping messages: ${String((error && error.message) || error)}`)
        return decision
      }
    }
    return typeof coordinator?.withPreStep === 'function' ? coordinator.withPreStep(payload, run) : run()
  }, { prepend: true })
}
