import { parameterSchemaSpecToJsonSchema, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { validateDefinition } from '../../engine/tool-definition.mjs'
import { validateCustomToolIdentities } from '../shared/capabilities/module-configuration.ts'
import { assertSafeConfigId } from './prompt-configs.ts'

export function compileCustomTool(tool: Record<string, unknown>): Record<string, unknown> {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) {
    throw new TypeError('custom tool must be an object')
  }
  const id = typeof tool.id === 'string' ? tool.id.trim() : ''
  assertSafeConfigId(id)
  const name = typeof tool.name === 'string' ? tool.name.trim() || id : tool.name === undefined ? id : tool.name
  const next: Record<string, unknown> = { ...tool, id, name }
  if (tool.parameters !== undefined) {
    try {
      next.parameters = parameterSchemaSpecToJsonSchema(tool.parameters as never)
    } catch (error) {
      throw new TypeError(`parameters: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const output = tool.output
  if (output === null || typeof output !== 'object' || Array.isArray(output)) {
    throw new TypeError('output.schema is required')
  }
  const outputRecord = output as Record<string, unknown>
  try {
    next.output = { ...outputRecord, schema: valueSchemaSpecToJsonSchema(outputRecord.schema as never) }
  } catch (error) {
    throw new TypeError(`output.schema: ${error instanceof Error ? error.message : String(error)}`)
  }
  validateDefinition(next)
  return next
}

export function inspectCustomTools(tools: readonly unknown[]) {
  const compiled: Record<string, unknown>[] = []
  if (!Array.isArray(tools)) return { compiled, errors: ['customTools must be an array'] }
  const errors = validateCustomToolIdentities(tools)
  if (errors.length > 0) return { compiled, errors }
  for (const [index, tool] of tools.entries()) {
    try {
      compiled.push(compileCustomTool(tool as Record<string, unknown>))
    } catch (error) {
      errors.push(`customTools[${index}]: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { compiled, errors }
}

export function validateCustomTools(tools: readonly unknown[]): string[] {
  return inspectCustomTools(tools).errors
}
