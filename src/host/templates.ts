import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import type { RuleDefinition } from '../shared/rules.ts'
import { compileRules } from '../../engine/rule-spec.mjs'

export interface PromptConfigTemplate {
  file: string
  content: string
  spec: RuleDefinition
}

export interface ToolTemplate {
  file: string
  content: string
  spec: Record<string, unknown>
}

const TEMPLATES_DIR = fileURLToPath(new URL('../templates', import.meta.url))

export function loadPromptTemplates(): PromptConfigTemplate[] {
  const entries = readdirSync(TEMPLATES_DIR, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const content = readFileSync(join(TEMPLATES_DIR, entry.name), 'utf8')
      const parsed = parseYaml(content, { logLevel: 'silent' })
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof (parsed as { id?: unknown }).id !== 'string'
        || (parsed as { id: string }).id.length === 0) {
        throw new Error(`prompt config template ${entry.name} must contain a single config object with a non-empty string id`)
      }
      compileRules([parsed])
      return { file: entry.name, content, spec: parsed as RuleDefinition }
    })
}

export function loadToolTemplates(): ToolTemplate[] {
  const dir = fileURLToPath(new URL('../templates/tools', import.meta.url))
  const entries = readdirSync(dir, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const content = readFileSync(join(dir, entry.name), 'utf8')
      const parsed = parseYaml(content, { logLevel: 'silent' })
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof (parsed as { id?: unknown }).id !== 'string'
        || (parsed as { id: string }).id.length === 0
        || typeof (parsed as { name?: unknown }).name !== 'string'
        || (parsed as { execute?: unknown }).execute === null
        || typeof (parsed as { execute?: unknown }).execute !== 'object') {
        throw new Error(`tool template ${entry.name} must contain id/name/execute`)
      }
      return { file: entry.name, content, spec: parsed as Record<string, unknown> }
    })
}
