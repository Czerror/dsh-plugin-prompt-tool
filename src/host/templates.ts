import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { RuleDefinition } from '../shared/rules.ts'
import { compileRulePlan } from '../engine/rule-spec.ts'
import { packageDirectory } from './paths.ts'
import { record } from './module-write.ts'

interface PromptConfigTemplate {
  file: string
  content: string
  spec: RuleDefinition
}

interface ToolTemplate {
  file: string
  content: string
  spec: Record<string, unknown>
}

const templates = packageDirectory('templates')

function loadTemplates<T>(dir: string, read: (spec: Record<string, unknown>, file: string) => T) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .map(file => {
      const content = readFileSync(join(dir, file), 'utf8')
      const parsed: unknown = parseYaml(content, { logLevel: 'silent' })
      if (!record(parsed) || typeof parsed.id !== 'string' || !parsed.id) {
        throw new Error(`template ${file} must contain a single object with a non-empty string id`)
      }
      return { file, content, spec: read(parsed, file) }
    })
}

function validatePromptTemplate(spec: unknown): asserts spec is RuleDefinition {
  compileRulePlan([spec])
}

export function loadPromptTemplates(): PromptConfigTemplate[] {
  return loadTemplates(templates, spec => {
    validatePromptTemplate(spec)
    return spec
  })
}

export function loadToolTemplates(): ToolTemplate[] {
  return loadTemplates(join(templates, 'tools'), (spec, file) => {
    if (typeof spec.name !== 'string' || !record(spec.execute)) throw new Error(`tool template ${file} must contain id/name/execute`)
    return spec
  })
}
