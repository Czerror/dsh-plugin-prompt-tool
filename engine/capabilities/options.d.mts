export const TOOL_PRESENTATION_MODES: readonly string[]

interface PluginField {
  kind: 'bool' | 'int' | 'text' | 'enum' | 'stringList' | 'passthrough'
  parse(value: unknown, plugin: string, key: string): unknown
}

export const pluginContracts: Readonly<Record<string, {
  fields: Readonly<Record<string, PluginField>>
  parse(config: unknown, plugin: string): Record<string, unknown>
}>>
